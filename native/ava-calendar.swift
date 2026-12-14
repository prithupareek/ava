// A small helper the assistant runs to change or delete events in the Mac's Calendar app,
// through Apple's own calendar interface (EventKit). It does one thing per run: it reads one
// JSON request on standard input and writes one JSON answer on standard output.
//
//   {"do":"check"}                                   -> the calendars it can see
//   {"do":"find",   "title":..., "on":..., ...}      -> the events that match, with what a card needs to say
//   {"do":"update", "title":..., "on":..., "scope":..., "set":{...}}
//   {"do":"delete", "title":..., "on":..., "scope":...}
//
// An event is named the way a person names it: its title and the day (or the exact time) it is
// on, and optionally its calendar. Exactly one event has to match; otherwise nothing is changed
// and the candidates are returned. It cannot invite anyone: EventKit has no way to add guests.
import EventKit
import Foundation

func emit(_ value: [String: Any]) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data("{\"error\":\"could not write the answer\"}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    exit(value["error"] == nil ? 0 : 1)
}
func fail(_ message: String, _ extra: [String: Any] = [:]) -> Never {
    var out = extra
    out["error"] = message
    emit(out)
}

let iso = ISO8601DateFormatter()
iso.formatOptions = [.withInternetDateTime]
let isoFraction = ISO8601DateFormatter()
isoFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
func parseTime(_ v: Any?) -> Date? {
    guard let s = v as? String else { return nil }
    return iso.date(from: s) ?? isoFraction.date(from: s)
}
func stamp(_ d: Date?) -> Any { d.map { iso.string(from: $0) } ?? NSNull() }

guard let request = (try? JSONSerialization.jsonObject(with: FileHandle.standardInput.readDataToEndOfFile())) as? [String: Any], let action = request["do"] as? String else {
    fail("The request was not a JSON object with a \"do\".")
}
if action == "version" { emit(["version": 1]) }

let store = EKEventStore()
do {
    let wait = DispatchSemaphore(value: 0)
    var granted = false
    if #available(macOS 14.0, *) {
        store.requestFullAccessToEvents { ok, _ in granted = ok; wait.signal() }
    } else {
        store.requestAccess(to: .event) { ok, _ in granted = ok; wait.signal() }
    }
    wait.wait()
    if !granted { fail("no-access") }
}

func describe(_ e: EKEvent) -> [String: Any] {
    let guests = (e.attendees ?? []).filter { !$0.isCurrentUser }
    return [
        "title": e.title ?? "",
        "start": stamp(e.startDate),
        "end": stamp(e.endDate),
        "all_day": e.isAllDay,
        "calendar": e.calendar?.title ?? "",
        "location": e.location ?? "",
        "repeats": e.hasRecurrenceRules,
        "detached": e.isDetached,
        "guests": guests.count,
        "guest_names": guests.prefix(8).map { $0.name ?? "someone" },
        "organised_by_them": e.organizer == nil || e.organizer?.isCurrentUser == true,
        "can_change": e.calendar?.allowsContentModifications ?? false,
    ]
}

if action == "check" {
    emit(["calendars": store.calendars(for: .event).map { ["name": $0.title, "can_change": $0.allowsContentModifications] }])
}

/// The events that match a title on a day (or at an exact time), in one calendar if one is named.
func matching() -> [EKEvent] {
    guard let title = (request["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else { fail("\"title\" is required.") }
    guard let on = parseTime(request["on"]) else { fail("\"on\" must be a time in ISO 8601 with a UTC offset: the start of the event, or any time on its day.") }
    let exact = request["exact_time"] as? Bool ?? false
    let zone = TimeZone(identifier: request["timezone"] as? String ?? "") ?? TimeZone.current
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = zone
    let dayStart = calendar.startOfDay(for: on)
    let dayEnd = calendar.date(byAdding: .day, value: 1, to: dayStart)!
    var calendars: [EKCalendar]? = nil
    if let name = request["calendar"] as? String, !name.isEmpty {
        let named = store.calendars(for: .event).filter { $0.title == name }
        if named.isEmpty { fail("There is no calendar called \"\(name)\".", ["calendars": store.calendars(for: .event).map { $0.title }]) }
        calendars = named
    }
    let all = store.events(matching: store.predicateForEvents(withStart: dayStart, end: dayEnd, calendars: calendars))
    let wanted = title.lowercased()
    var hits = all.filter { ($0.title ?? "").lowercased() == wanted }
    if hits.isEmpty { hits = all.filter { ($0.title ?? "").lowercased().contains(wanted) } }
    if exact { hits = hits.filter { abs($0.startDate.timeIntervalSince(on)) < 90 } }
    return hits
}

func one() -> EKEvent {
    let hits = matching()
    if hits.isEmpty { fail("not-found") }
    if hits.count > 1 { fail("several", ["events": hits.prefix(8).map(describe)]) }
    return hits[0]
}

if action == "find" {
    emit(["events": matching().prefix(8).map(describe)])
}

/// "this" is one date; "future" is this date and every later one; "all" is the whole series.
func target(_ e: EKEvent) -> (EKEvent, EKSpan) {
    let scope = request["scope"] as? String ?? "this"
    if !e.hasRecurrenceRules || scope == "this" { return (e, .thisEvent) }
    if scope == "future" { return (e, .futureEvents) }
    // The whole series: the same change made from its first date onward.
    if let id = e.eventIdentifier, let first = store.event(withIdentifier: id) { return (first, .futureEvents) }
    return (e, .futureEvents)
}

if action == "update" || action == "delete" {
    let found = one()
    if !(found.calendar?.allowsContentModifications ?? false) { fail("read-only", ["event": describe(found)]) }
    let before = describe(found)
    let scope = request["scope"] as? String ?? "this"
    let (event, span) = target(found)
    do {
        if action == "delete" {
            try store.remove(event, span: span, commit: true)
            emit(["done": "deleted", "was": before, "scope": found.hasRecurrenceRules ? scope : "this"])
        }
        guard let set = request["set"] as? [String: Any], !set.isEmpty else { fail("Nothing to change was given.") }
        // A change to the whole series moves each date by the same amount, measured on the date that was named.
        let shiftStart = parseTime(set["start"]).map { $0.timeIntervalSince(found.startDate) }
        let length = (parseTime(set["end"]) ?? found.endDate).timeIntervalSince(parseTime(set["start"]) ?? found.startDate)
        if let title = set["title"] as? String, !title.isEmpty { event.title = title }
        if let shift = shiftStart { event.startDate = event.startDate.addingTimeInterval(shift) }
        if set["start"] != nil || set["end"] != nil {
            if length < 0 { fail("The end is before the start.") }
            event.endDate = event.startDate.addingTimeInterval(length)
        }
        if let allDay = set["all_day"] as? Bool { event.isAllDay = allDay }
        if let location = set["location"] as? String { event.location = location }
        if let notes = set["notes"] as? String { event.notes = notes }
        if let name = set["calendar"] as? String, !name.isEmpty {
            guard let moved = store.calendars(for: .event).first(where: { $0.title == name && $0.allowsContentModifications }) else { fail("There is no calendar called \"\(name)\" that can be changed.") }
            event.calendar = moved
        }
        try store.save(event, span: span, commit: true)
        emit(["done": "updated", "was": before, "now": describe(event), "scope": found.hasRecurrenceRules ? scope : "this"])
    } catch {
        fail("Calendar would not make the change: \(error.localizedDescription)")
    }
}

fail("Unknown request: \(action)")
