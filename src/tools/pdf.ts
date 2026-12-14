import fs from "node:fs";
import path from "node:path";
import { PDFCheckBox, PDFDocument, PDFDropdown, PDFOptionList, PDFRadioGroup, PDFTextField } from "pdf-lib";
import { config } from "../config";
import { notifyFile } from "../notify";
import { profile } from "../profile";
import { ToolDef, ToolError, firstLine, requireString } from "./types";

/**
 * Filling in PDF forms the owner sends.
 *
 * A PDF that arrives in the chat is kept in data/inbox. These tools list the blanks in it and
 * write a filled-in copy, which goes back to the owner in the chat and nowhere else. The
 * owner's personal details can be put in by name ({{email}}, {{birthday}}) without the
 * assistant seeing them: the code fills them in from what is on file.
 */

const inbox = () => path.join(config.dataDir, "inbox");
const KEEP = 20;

/** Keep a PDF the owner sent, and return the short name the tools know it by. */
export function keepPdf(name: string, bytes: Buffer): string {
  fs.mkdirSync(inbox(), { recursive: true, mode: 0o700 });
  const safe = name.replace(/[^\w. -]+/g, "_").replace(/^\.+/, "").slice(0, 80) || "file.pdf";
  const n = Date.now().toString(36);
  const file = `${n}-${safe.toLowerCase().endsWith(".pdf") ? safe : `${safe}.pdf`}`;
  fs.writeFileSync(path.join(inbox(), file), bytes, { mode: 0o600 });
  for (const old of fs.readdirSync(inbox()).sort().slice(0, -KEEP)) fs.rmSync(path.join(inbox(), old), { force: true });
  return file;
}

function open(file: string): string {
  const name = path.basename(requireString({ file }, "file"));
  const full = path.join(inbox(), name);
  if (!fs.existsSync(full)) {
    const have = fs.existsSync(inbox()) ? fs.readdirSync(inbox()).sort().slice(-5) : [];
    throw new ToolError(`There is no file called "${name}". ${have.length ? `Recent ones: ${have.join(", ")}.` : "They need to send the PDF in the chat first."}`);
  }
  return full;
}

const fill = (value: unknown, details: Record<string, string>) =>
  String(value ?? "").replace(/\{\{\s*([\w ]+?)\s*\}\}/g, (whole, key: string) => {
    const k = key.toLowerCase();
    if (k === "today") return new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, month: "2-digit", day: "2-digit", year: "numeric" }).format(new Date());
    if (!(k in details)) throw new ToolError(`There is no "${k}" on file for them. Ask them for it (and keep it with save_personal_detail), or leave that blank.`);
    return details[k];
  });

export const pdfTools: ToolDef[] = [
  {
    name: "pdf_form_fields",
    description: "List the blanks in a PDF form they sent in the chat: each field's name, its kind (text, tick-box, choice) and what is in it now. Use the file name given when the PDF arrived.",
    risk: "read",
    input_schema: { type: "object", properties: { file: { type: "string" } }, required: ["file"] },
    async run(input) {
      const doc = await PDFDocument.load(fs.readFileSync(open(input.file)), { ignoreEncryption: true });
      const fields = doc.getForm().getFields();
      if (!fields.length) return "This PDF has no fillable fields (it is a flat document or a scan). It cannot be filled in this way; they would need to fill it in by hand or with a PDF app.";
      return fields
        .map((f) => {
          const name = f.getName();
          if (f instanceof PDFTextField) return `${name} | text${f.getMaxLength() ? ` (max ${f.getMaxLength()})` : ""} | ${f.getText() ?? ""}`;
          if (f instanceof PDFCheckBox) return `${name} | tick-box | ${f.isChecked() ? "ticked" : "not ticked"}`;
          if (f instanceof PDFDropdown || f instanceof PDFOptionList) return `${name} | choice of: ${f.getOptions().join(" / ")} | ${f.getSelected().join(", ")}`;
          if (f instanceof PDFRadioGroup) return `${name} | one of: ${f.getOptions().join(" / ")} | ${f.getSelected() ?? ""}`;
          return `${name} | (a kind that cannot be filled in here)`;
        })
        .join("\n");
    },
  },
  {
    name: "pdf_form_fill",
    description:
      "Fill in a PDF form they sent and send the filled copy back to them in the chat. values maps field names (from pdf_form_fields) to what goes in: text for a text field, true or false for a tick-box, one of the listed options for a choice. For their own details write the name in double braces and it is filled in from what is on file without you needing to know it: {{name}}, {{email}}, {{phone}}, {{birthday}}, {{address}}, {{city}}, {{state}}, {{zip}}, and {{today}} for today's date. Leave out fields you do not have an answer for, and tell them which those were. Never guess at a signature, an identity number or a payment detail.",
    risk: "safe",
    input_schema: {
      type: "object",
      properties: { file: { type: "string" }, values: { type: "object", description: "Field name to value." }, lock: { type: "boolean", description: "Make the filled copy uneditable. Only if they ask." } },
      required: ["file", "values"],
    },
    async run(input) {
      const source = open(input.file);
      const values = input.values && typeof input.values === "object" ? (input.values as Record<string, unknown>) : {};
      if (!Object.keys(values).length) throw new ToolError('"values" must map at least one field name to a value.');
      const doc = await PDFDocument.load(fs.readFileSync(source), { ignoreEncryption: true });
      const form = doc.getForm();
      const details = profile();
      const done: string[] = [];
      const missed: string[] = [];
      for (const [name, raw] of Object.entries(values)) {
        const field = form.getFieldMaybe(name);
        if (!field) {
          missed.push(`${name} (no such field)`);
          continue;
        }
        try {
          if (field instanceof PDFTextField) field.setText(fill(raw, details));
          else if (field instanceof PDFCheckBox) (raw === true || /^(true|yes|x|on|ticked)$/i.test(String(raw)) ? field.check() : field.uncheck());
          else if (field instanceof PDFDropdown || field instanceof PDFOptionList || field instanceof PDFRadioGroup) field.select(fill(raw, details));
          else throw new Error("this kind of field cannot be filled in here");
          done.push(name);
        } catch (e) {
          if (e instanceof ToolError) throw e;
          // The form's own complaint can repeat what was put in. When that came from their saved details, it is not passed on.
          missed.push(typeof raw === "string" && raw.includes("{{") ? `${name} (the form would not take their saved detail there)` : `${name} (${firstLine(e, 100)})`);
        }
      }
      if (!done.length) throw new ToolError(`Nothing could be filled in: ${missed.join("; ")}. Check the field names with pdf_form_fields.`);
      if (input.lock === true) form.flatten();
      const bytes = Buffer.from(await doc.save());
      const name = path.basename(source).replace(/^[a-z0-9]+-/, "").replace(/\.pdf$/i, "") + " (filled).pdf";
      await notifyFile(bytes, name, `Filled in ${done.length} field${done.length === 1 ? "" : "s"}. Check it over before you send it on.`);
      return `Filled ${done.length} field(s) and sent the copy to them in the chat as "${name}".${missed.length ? ` Not filled: ${missed.join("; ")}.` : ""} Tell them which blanks are still theirs to fill (signatures always are).`;
    },
  },
];
