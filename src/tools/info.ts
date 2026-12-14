import { config } from "../config";
import { ToolDef, ToolError, requireString } from "./types";

/**
 * Everyday facts answered straight from a public data service, with no key and no browser:
 * weather, exchange rates, the time somewhere else. These are quicker and steadier than a web
 * search, and what they return is numbers and fixed labels put into words here, so unlike a
 * web page it carries nobody else's writing and does not mark the run as having read outside
 * content. Only the place name or currency codes leave the computer.
 */

const UA = { "User-Agent": "personal-assistant", Accept: "application/json" };

async function getJson(url: string, ms = 7000): Promise<any> {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res.json();
}

/** Letters, digits and plain punctuation only, so a label from a data service is just a label. */
const label = (v: unknown, max = 60) => String(v ?? "").replace(/[^\p{L}\p{N} ,.'()/%-]/gu, "").replace(/\s+/g, " ").trim().slice(0, max);

const sky = (v: unknown) => label(v).toLowerCase();

// ---- weather -----------------------------------------------------------------------------

interface Forecast {
  place: string;
  source: string;
  now?: { temp: number; feels?: number; sky: string; wind?: number };
  /** The coming hours, local time. */
  hours: Array<{ at: string; temp: number; rain?: number; sky: string }>;
  days: Array<{ day: string; high?: number; low?: number; rain?: number; sky: string; nightRain?: number }>;
  /** When the sun comes up and goes down there, today and tomorrow, as local clock times. */
  sun?: Array<{ day: string; rise: string; set: string }>;
}

/**
 * Sunrise and sunset on one calendar day at a place, worked out here from its latitude and
 * longitude by the standard sunrise equation (the one NOAA's calculator uses), good to a
 * minute or two. Nothing is sent anywhere. Undefined where the sun does not rise or set that day.
 */
export function sunTimes(lat: number, lon: number, year: number, month: number, day: number): { rise: number; set: number } | undefined {
  const rad = Math.PI / 180;
  const DAY_MS = 86_400_000;
  // Days since noon on 1 January 2000, at noon of this date; then the moment the sun is highest at this longitude.
  const n = Date.UTC(year, month - 1, day, 12) / DAY_MS + 2440587.5 - 2451545 + 0.0008;
  const noon = n - lon / 360;
  const M = (((357.5291 + 0.98560028 * noon) % 360) + 360) % 360;
  const C = 1.9148 * Math.sin(M * rad) + 0.02 * Math.sin(2 * M * rad) + 0.0003 * Math.sin(3 * M * rad);
  const lambda = (M + C + 180 + 102.9372) % 360;
  const transit = 2451545 + noon + 0.0053 * Math.sin(M * rad) - 0.0069 * Math.sin(2 * lambda * rad);
  const sinDec = Math.sin(lambda * rad) * Math.sin(23.4397 * rad);
  const cosDec = Math.cos(Math.asin(sinDec));
  // The sun's upper edge on the horizon, with the usual allowance for the air bending its light.
  const cosHour = (Math.sin(-0.833 * rad) - Math.sin(lat * rad) * sinDec) / (Math.cos(lat * rad) * cosDec);
  if (!Number.isFinite(cosHour) || cosHour < -1 || cosHour > 1) return undefined;
  const hour = Math.acos(cosHour) / rad / 360;
  const ms = (julian: number) => Math.round((julian - 2440587.5) * DAY_MS);
  return { rise: ms(transit - hour), set: ms(transit + hour) };
}

/** Today's and tomorrow's sunrise and sunset at a place, on that place's own clock. */
function sunFor(lat: number, lon: number, timeZone: string | undefined, now = Date.now()): Forecast["sun"] {
  if (!timeZone || !Number.isFinite(lat) || !Number.isFinite(lon)) return undefined;
  try {
    const clock = (ms: number) => new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(ms);
    const out: NonNullable<Forecast["sun"]> = [];
    for (const [label, at] of [["today", now], ["tomorrow", now + 86_400_000]] as const) {
      const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at).split("-").map(Number);
      const s = sunTimes(lat, lon, y, m, d);
      if (s) out.push({ day: label, rise: clock(s.rise), set: clock(s.set) });
    }
    return out.length ? out : undefined;
  } catch {
    return undefined; // a time zone name this computer does not know
  }
}

// World Meteorological Organization weather codes, as Open-Meteo reports them.
const WMO: Record<number, string> = {
  0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "overcast", 45: "fog", 48: "freezing fog", 51: "light drizzle", 53: "drizzle", 55: "heavy drizzle", 56: "freezing drizzle", 57: "freezing drizzle",
  61: "light rain", 63: "rain", 65: "heavy rain", 66: "freezing rain", 67: "freezing rain", 71: "light snow", 73: "snow", 75: "heavy snow", 77: "snow grains", 80: "light showers", 81: "showers", 82: "heavy showers",
  85: "snow showers", 86: "heavy snow showers", 95: "thunderstorms", 96: "thunderstorms with hail", 99: "thunderstorms with hail",
};

const hourLabel = (iso: string, timeZone?: string) => new Intl.DateTimeFormat("en-US", { weekday: "short", hour: "numeric", timeZone }).format(new Date(iso));
const dayLabel = (iso: string) => new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${iso.slice(0, 10)}T12:00:00Z`));

async function geocode(place: string): Promise<{ name: string; lat: number; lon: number; country: string } | undefined> {
  const r = await getJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(place)}&count=1&language=en&format=json`);
  const g = r.results?.[0];
  if (!g) return undefined;
  return { name: [g.name, g.admin1, g.country_code].map((x) => label(x, 40)).filter(Boolean).join(", "), lat: g.latitude, lon: g.longitude, country: String(g.country_code ?? "") };
}

async function fromOpenMeteo(g: { name: string; lat: number; lon: number }): Promise<Forecast> {
  const r = await getJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${g.lat}&longitude=${g.lon}&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m&hourly=temperature_2m,precipitation_probability,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto&forecast_days=7&forecast_hours=24`,
  );
  const h = r.hourly ?? {};
  const d = r.daily ?? {};
  // Times come back as local wall-clock strings with no offset, so they are labelled as written.
  const local = (t: string) => new Intl.DateTimeFormat("en-US", { weekday: "short", hour: "numeric", timeZone: "UTC" }).format(new Date(`${t}:00Z`));
  return {
    place: g.name,
    source: "Open-Meteo",
    now: r.current && { temp: r.current.temperature_2m, feels: r.current.apparent_temperature, sky: WMO[r.current.weather_code] ?? "", wind: r.current.wind_speed_10m },
    hours: (h.time ?? []).map((t: string, i: number) => ({ at: local(t), temp: h.temperature_2m[i], rain: h.precipitation_probability?.[i] ?? undefined, sky: WMO[h.weather_code[i]] ?? "" })),
    days: (d.time ?? []).map((t: string, i: number) => ({ day: dayLabel(t), high: d.temperature_2m_max[i], low: d.temperature_2m_min[i], rain: d.precipitation_probability_max?.[i] ?? undefined, sky: WMO[d.weather_code[i]] ?? "" })),
    // The service's own figures when it sends them (local wall-clock times, like the rest); otherwise worked out here.
    sun: sunFromService(d.sunrise, d.sunset) ?? sunFor(g.lat, g.lon, typeof r.timezone === "string" ? r.timezone : undefined),
  };
}

/** Sunrise and sunset as a service lists them, a local time for each day starting today: "2026-12-02T07:07". */
function sunFromService(rises: unknown, sets: unknown): Forecast["sun"] {
  if (!Array.isArray(rises) || !Array.isArray(sets)) return undefined;
  const clock = (t: unknown) => {
    const m = String(t ?? "").match(/T(\d{2}):(\d{2})/);
    return m ? `${Number(m[1]) % 12 || 12}:${m[2]} ${Number(m[1]) < 12 ? "AM" : "PM"}` : "";
  };
  const out = ["today", "tomorrow"].map((day, i) => ({ day, rise: clock(rises[i]), set: clock(sets[i]) })).filter((s) => s.rise && s.set);
  return out.length ? out : undefined;
}

/** The US National Weather Service. Covers the United States only. */
async function fromNws(g: { name: string; lat: number; lon: number }): Promise<Forecast> {
  const point = await getJson(`https://api.weather.gov/points/${g.lat.toFixed(4)},${g.lon.toFixed(4)}`);
  const zone = String(point.properties?.timeZone ?? "") || undefined;
  const [hourly, daily] = await Promise.all([getJson(point.properties.forecastHourly), getJson(point.properties.forecast)]);
  const hp: any[] = hourly.properties?.periods ?? [];
  const days = new Map<string, Forecast["days"][number]>();
  for (const p of (daily.properties?.periods ?? []) as any[]) {
    const key = String(p.startTime).slice(0, 10);
    const day = days.get(key) ?? { day: dayLabel(key), sky: "" };
    const chance = p.probabilityOfPrecipitation?.value ?? 0;
    // The day's sky and chance of rain describe the daytime; the night is noted separately.
    if (p.isDaytime) Object.assign(day, { high: p.temperature, sky: sky(p.shortForecast), rain: chance });
    else Object.assign(day, { low: p.temperature, sky: day.sky || `${sky(p.shortForecast)} overnight`, nightRain: chance, rain: day.rain ?? chance });
    days.set(key, day);
  }
  return {
    place: g.name,
    source: "the National Weather Service",
    now: hp[0] && { temp: hp[0].temperature, sky: sky(hp[0].shortForecast), wind: Number.parseInt(hp[0].windSpeed, 10) || undefined },
    hours: hp.slice(0, 24).map((p) => ({ at: hourLabel(p.startTime, zone), temp: p.temperature, rain: p.probabilityOfPrecipitation?.value ?? undefined, sky: sky(p.shortForecast) })),
    days: [...days.values()],
    // This service does not give the sun's times; they are worked out here from where the place is.
    sun: sunFor(g.lat, g.lon, zone),
  };
}

async function fromWttr(place: string): Promise<Forecast> {
  const r = await getJson(`https://wttr.in/${encodeURIComponent(place)}?format=j1`, 10_000);
  const c = r.current_condition?.[0];
  const area = r.nearest_area?.[0];
  const hours: Forecast["hours"] = [];
  for (const d of (r.weather ?? []) as any[]) {
    for (const h of d.hourly ?? []) hours.push({ at: `${dayLabel(d.date).split(",")[0]} ${String(Number(h.time) / 100).padStart(2, "0")}:00`, temp: Number(h.tempF), rain: Number(h.chanceofrain), sky: label(h.weatherDesc?.[0]?.value).toLowerCase() });
  }
  return {
    place: [area?.areaName?.[0]?.value, area?.region?.[0]?.value].map((x) => label(x, 40)).filter(Boolean).join(", ") || label(place),
    source: "wttr.in",
    now: c && { temp: Number(c.temp_F), feels: Number(c.FeelsLikeF), sky: label(c.weatherDesc?.[0]?.value).toLowerCase(), wind: Number(c.windspeedMiles) },
    hours: hours.slice(0, 16),
    days: ((r.weather ?? []) as any[]).map((d) => ({ day: dayLabel(d.date), high: Number(d.maxtempF), low: Number(d.mintempF), rain: Math.max(...(d.hourly ?? []).map((h: any) => Number(h.chanceofrain) || 0)), sky: label(d.hourly?.[4]?.weatherDesc?.[0]?.value).toLowerCase() })),
    sun: (() => {
      const time = (v: unknown) => (String(v ?? "").match(/^\s*0?(\d{1,2}:\d{2})\s*([AP]M)\s*$/i) ?? []).slice(1, 3).join(" ").toUpperCase();
      const out = ["today", "tomorrow"].map((day, i) => ({ day, rise: time(r.weather?.[i]?.astronomy?.[0]?.sunrise), set: time(r.weather?.[i]?.astronomy?.[0]?.sunset) })).filter((s) => s.rise && s.set);
      return out.length ? out : undefined;
    })(),
  };
}

const down = new Map<string, number>();

export async function forecast(place: string): Promise<Forecast> {
  const errors: string[] = [];
  const g = await geocode(place).catch((e) => void errors.push((e as Error).message));
  // The national service first where there is one, then the worldwide ones. A source that has
  // just failed is left out for a while, so one that is down does not slow every answer.
  const attempts: Array<[string, () => Promise<Forecast>]> = [];
  if (g?.country === "US") attempts.push(["nws", () => fromNws(g)]);
  if (g) attempts.push(["open-meteo", () => fromOpenMeteo(g)]);
  attempts.push(["wttr", () => fromWttr(place)]);
  const usable = attempts.filter(([name]) => (down.get(name) ?? 0) < Date.now());
  for (const [name, attempt] of usable.length ? usable : attempts) {
    try {
      const f = await attempt();
      if (f.now || f.days.length) return f;
    } catch (e) {
      down.set(name, Date.now() + 10 * 60_000);
      errors.push((e as Error).message);
    }
  }
  throw new ToolError(`Could not get the weather for "${place}" (${errors.join("; ").slice(0, 300) || "place not found"}). Check the spelling of the place, or fall back to a web search.`);
}

function render(f: Forecast, metric: boolean): string {
  const t = (v?: number) => (v === undefined || Number.isNaN(v) ? "?" : `${Math.round(metric ? ((v - 32) * 5) / 9 : v)}°${metric ? "C" : "F"}`);
  const w = (v?: number) => (v === undefined || Number.isNaN(v) ? "" : `, wind ${Math.round(metric ? v * 1.609 : v)} ${metric ? "km/h" : "mph"}`);
  const rain = (v?: number) => (v === undefined || Number.isNaN(v) ? "" : `, ${Math.round(v)}% chance of rain`);
  const lines = [`Weather for ${f.place} (from ${f.source}):`];
  if (f.now) lines.push(`Now: ${t(f.now.temp)}${f.now.feels !== undefined && Math.abs(f.now.feels - f.now.temp) >= 3 ? `, feels like ${t(f.now.feels)}` : ""}, ${f.now.sky}${w(f.now.wind)}`);
  // So that "this evening" is not suggested for something that needs daylight after it has gone.
  if (f.sun?.length) lines.push(`Sun (local time there): ${f.sun.map((s) => `${s.day} up ${s.rise}, down ${s.set}`).join("; ")}`);
  if (f.hours.length) {
    lines.push("Coming hours:");
    // Every second hour is enough to see the shape of the day.
    for (const h of f.hours.filter((_, i) => f.hours.length <= 12 || i % 2 === 0)) lines.push(`- ${h.at}: ${t(h.temp)}, ${h.sky}${rain(h.rain)}`);
  }
  if (f.days.length) {
    lines.push("Coming days:");
    for (const d of f.days.slice(0, 7)) {
      const temps = [d.high !== undefined && `high ${t(d.high)}`, d.low !== undefined && `low ${t(d.low)}`].filter(Boolean).join(", ");
      const night = d.nightRain !== undefined && d.high !== undefined && d.nightRain - (d.rain ?? 0) >= 25 ? ` (${Math.round(d.nightRain)}% overnight)` : "";
      lines.push(`- ${d.day}: ${temps}, ${d.sky}${rain(d.rain)}${night}`);
    }
  }
  return lines.join("\n");
}

// ---- tools -------------------------------------------------------------------------------

export const infoTools: ToolDef[] = [
  {
    name: "weather",
    description:
      "Current weather and the forecast for a place: now, the coming 24 hours, and the next 7 days, with today's and tomorrow's sunrise and sunset. Use this for anything about weather (\"do I need a jacket\", \"will it rain Saturday in Verona\") instead of a web search. Give a city or town, with the state or country when the name is ambiguous; use where they live if they do not say.",
    risk: "safe",
    input_schema: {
      type: "object",
      properties: {
        place: { type: "string", description: "City or town, e.g. 'Denver' or 'Verona, California'." },
        units: { type: "string", enum: ["us", "metric"], description: "us (Fahrenheit, mph; the default) or metric." },
      },
      required: ["place"],
    },
    async run(input) {
      return render(await forecast(requireString(input, "place").slice(0, 80)), input.units === "metric");
    },
  },
  {
    name: "convert_currency",
    description: "Convert an amount between currencies at today's reference rate (European Central Bank figures), e.g. 250 EUR to USD.",
    risk: "safe",
    input_schema: {
      type: "object",
      properties: { amount: { type: "number" }, from: { type: "string", description: "Three-letter code, e.g. EUR." }, to: { type: "string", description: "Three-letter code, e.g. USD." } },
      required: ["amount", "from", "to"],
    },
    async run(input) {
      const code = (k: string) => {
        const c = requireString(input, k).toUpperCase();
        if (!/^[A-Z]{3}$/.test(c)) throw new ToolError(`"${k}" must be a three-letter currency code such as USD.`);
        return c;
      };
      const [from, to] = [code("from"), code("to")];
      const amount = Number(input.amount);
      if (!Number.isFinite(amount)) throw new ToolError(`"amount" must be a number.`);
      const r = await getJson(`https://api.frankfurter.dev/v1/latest?base=${from}&symbols=${to}`).catch((e) => {
        throw new ToolError(`Could not get the exchange rate (${(e as Error).message}). Check the currency codes, or fall back to a web search.`);
      });
      const rate = Number(r.rates?.[to]);
      if (!Number.isFinite(rate)) throw new ToolError(`No rate for ${from} to ${to}.`);
      return `${amount} ${from} = ${(amount * rate).toFixed(2)} ${to} (rate ${rate}, as of ${label(r.date, 10)}).`;
    },
  },
  {
    name: "time_in",
    description: "The current local time and date somewhere else, by IANA timezone (e.g. Europe/London, Asia/Kolkata, America/New_York). Use for \"what time is it in...\" and for working out meeting times across timezones.",
    risk: "safe",
    input_schema: { type: "object", properties: { timezone: { type: "string" } }, required: ["timezone"] },
    run(input) {
      const zone = requireString(input, "timezone");
      try {
        const f = (timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date());
        return `${zone}: ${f(zone)}. Here (${config.timezone}): ${f(config.timezone)}.`;
      } catch {
        throw new ToolError(`"${zone}" is not a timezone name. Use the IANA form, e.g. Europe/Paris.`);
      }
    },
  },
  {
    name: "venmo_link",
    description:
      "Make a Venmo link they can tap to request money from someone or pay them, with the person, amount and note already filled in. You cannot send money or requests yourself; this is the next best thing. They confirm in the Venmo app. recipient is the person's Venmo username if you know it, otherwise their phone number.",
    risk: "safe",
    input_schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["request", "pay"] },
        recipient: { type: "string", description: "Venmo username (without @) or phone number." },
        amount: { type: "number" },
        note: { type: "string", description: "What it is for, a few words." },
      },
      required: ["kind", "recipient", "amount"],
    },
    run(input) {
      const amount = Number(input.amount);
      if (!(amount > 0 && amount < 100_000)) throw new ToolError("amount must be a positive number of dollars.");
      const who = requireString(input, "recipient").replace(/^@/, "").trim();
      const recipient = /^[+\d][\d\s().-]{6,}$/.test(who) ? who.replace(/\D/g, "") : who;
      const q = new URLSearchParams({ txn: input.kind === "pay" ? "pay" : "charge", audience: "private", recipients: recipient, amount: amount.toFixed(2), note: typeof input.note === "string" ? input.note.slice(0, 200) : "" });
      return `Give them this link on its own line; tapping it opens Venmo with everything filled in for them to confirm:\nhttps://venmo.com/?${q.toString()}`;
    },
  },
  {
    name: "ride_link",
    description: "Make a link that opens Uber with the destination (and pickup, if not where they are) filled in, for them to confirm. You cannot book a ride yourself.",
    risk: "safe",
    input_schema: { type: "object", properties: { to: { type: "string", description: "The destination: a full address or a place name with its city." }, from: { type: "string", description: "Pickup address. Leave out to use where they are." } }, required: ["to"] },
    run(input) {
      const q = new URLSearchParams({ action: "setPickup" });
      if (typeof input.from === "string" && input.from.trim()) q.set("pickup[formatted_address]", input.from.trim());
      else q.set("pickup", "my_location");
      q.set("dropoff[formatted_address]", requireString(input, "to"));
      return `Give them this link on its own line; it opens Uber with the trip filled in for them to confirm:\nhttps://m.uber.com/ul/?${q.toString()}`;
    },
  },
];
