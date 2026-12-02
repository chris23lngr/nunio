import { describe, expect, it } from "vitest";
import type { OriginalMail } from "./writes.js";
import { composeMail, forwardDraft, replyDraft } from "./writes.js";

/** A message's header lines, unfolded, by lowercase name; and its body. */
function parse(raw: Buffer) {
  const source = raw.toString("utf8");
  const split = source.indexOf("\r\n\r\n");
  const headers = new Map<string, string>();
  for (const line of source
    .slice(0, split)
    .replace(/\r\n[ \t]+/g, " ")
    .split("\r\n")) {
    const colon = line.indexOf(":");
    headers.set(
      line.slice(0, colon).toLowerCase(),
      line.slice(colon + 1).trim(),
    );
  }
  return { headers, body: source.slice(split + 4) };
}

/** Quoted-printable text decoded as UTF-8. */
const unquote = (text: string) =>
  Buffer.from(
    text
      .replace(/=\r\n/g, "")
      .replace(/=([0-9A-F]{2})/g, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      ),
    "latin1",
  ).toString("utf8");

const original = (mail: Partial<OriginalMail> = {}): OriginalMail => ({
  from: ["lenz@uni.test"],
  replyTo: [],
  to: ["lea@uni.test"],
  cc: [],
  shown: {
    from: ["Prof. Lenz <lenz@uni.test>"],
    to: ["lea@uni.test"],
    cc: [],
  },
  subject: "Sprechstunde",
  date: new Date("2026-11-20T09:00:00Z"),
  messageId: "<sprechstunde@uni.test>",
  references: [],
  text: "Die Sprechstunde ist verschoben.",
  attachments: [],
  attachmentNames: [],
  ...mail,
});

describe("a mail nunio sends", () => {
  it("is plain UTF-8 text from the Connection's address alone, with nothing added", async () => {
    const body =
      "Hallo Herr Lenz,\n\nkönnen wir uns Donnerstag treffen?\n\nGrüße\nLea";
    const { raw, messageId, envelope } = await composeMail("lea@uni.test", {
      to: ["lenz@uni.test"],
      cc: ["tutor@uni.test"],
      bcc: ["lea.privat@uni.test"],
      subject: "Treffen am Donnerstag",
      text: body,
    });

    const { headers, body: sent } = parse(raw);
    expect(headers.get("from")).toBe("lea@uni.test");
    expect(headers.get("to")).toBe("lenz@uni.test");
    expect(headers.get("cc")).toBe("tutor@uni.test");
    expect(headers.get("subject")).toBe("Treffen am Donnerstag");
    expect(headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(headers.get("message-id")).toBe(messageId);
    expect(messageId).toMatch(/^<[^<>\s]+@uni\.test>$/);
    // Blind copies go only in the envelope.
    expect(headers.has("bcc")).toBe(false);
    expect(envelope).toEqual({
      from: "lea@uni.test",
      to: ["lenz@uni.test", "tutor@uni.test", "lea.privat@uni.test"],
    });
    // Exactly the body, then the line break that ends a message: no signature, footer or HTML.
    expect(unquote(sent).replace(/\r\n/g, "\n")).toBe(`${body}\n`);
    expect(raw.toString("utf8")).not.toMatch(/text\/html|multipart/i);
  });

  it("carries the threading headers it is given", async () => {
    const { raw } = await composeMail("lea@uni.test", {
      to: ["lenz@uni.test"],
      cc: [],
      bcc: [],
      subject: "Re: Sprechstunde",
      text: "Danke!",
      inReplyTo: "<sprechstunde@uni.test>",
      references: ["<erste@uni.test>", "<sprechstunde@uni.test>"],
    });

    const { headers } = parse(raw);
    expect(headers.get("in-reply-to")).toBe("<sprechstunde@uni.test>");
    expect(headers.get("references")).toBe(
      "<erste@uni.test> <sprechstunde@uni.test>",
    );
  });
});

describe("a reply", () => {
  const body = { replyAll: false, body: "Danke!" };

  it("goes to the sender, as Re:, threaded after the original", () => {
    expect(
      replyDraft(
        "lea@uni.test",
        original({ references: ["<erste@uni.test>"] }),
        body,
      ),
    ).toEqual({
      to: ["lenz@uni.test"],
      cc: [],
      bcc: [],
      subject: "Re: Sprechstunde",
      text: "Danke!",
      inReplyTo: "<sprechstunde@uni.test>",
      references: ["<erste@uni.test>", "<sprechstunde@uni.test>"],
    });
  });

  it("goes to the Reply-To when the original names one, and keeps a subject that is already a reply", () => {
    const draft = replyDraft(
      "lea@uni.test",
      original({
        replyTo: ["sekretariat@uni.test"],
        subject: "AW: Sprechstunde",
      }),
      body,
    );

    expect(draft.to).toEqual(["sekretariat@uni.test"]);
    expect(draft.subject).toBe("AW: Sprechstunde");
  });

  it("with replyAll copies everyone else it went to, never the student or a repeat", () => {
    const draft = replyDraft(
      "Lea@Uni.test",
      original({
        to: ["lea@uni.test", "tutor@uni.test", "LENZ@uni.test"],
        cc: ["kurs@uni.test", "tutor@uni.test"],
      }),
      { replyAll: true, body: "Danke!" },
    );

    expect(draft.to).toEqual(["lenz@uni.test"]);
    expect(draft.cc).toEqual(["tutor@uni.test", "kurs@uni.test"]);
  });

  it("to the student's own mail goes to whom it was sent", () => {
    const draft = replyDraft(
      "lea@uni.test",
      original({ from: ["lea@uni.test"], to: ["lenz@uni.test"] }),
      body,
    );

    expect(draft.to).toEqual(["lenz@uni.test"]);
  });

  it("carries only the latest References of a mail that lists many", () => {
    const many = Array.from({ length: 50 }, (_, n) => `<m${n}@uni.test>`);
    const draft = replyDraft(
      "lea@uni.test",
      original({ references: many }),
      body,
    );

    expect(draft.references).toHaveLength(20);
    expect(draft.references!.at(-1)).toBe("<sprechstunde@uni.test>");
    expect(draft.references![0]).toBe("<m31@uni.test>");
  });
});

describe("a forward", () => {
  it("puts the note above the original's header block and text, as Fwd:, with its attachments", () => {
    const attachment = {
      filename: "Folien.pdf",
      contentType: "application/pdf",
      content: Buffer.from("%PDF-1.4"),
    };
    const draft = forwardDraft(
      original({
        shown: {
          from: ["Prof. Lenz <lenz@uni.test>"],
          to: ["lea@uni.test"],
          cc: ["kurs@uni.test"],
        },
        attachments: [attachment],
      }),
      { to: ["tutor@uni.test"], cc: [], note: "Zur Info." },
    );

    expect(draft).toMatchObject({
      to: ["tutor@uni.test"],
      cc: [],
      bcc: [],
      subject: "Fwd: Sprechstunde",
      attachments: [attachment],
    });
    expect(draft.text).toBe(
      [
        "Zur Info.",
        "",
        "---------- Weitergeleitete Nachricht ----------",
        "Von: Prof. Lenz <lenz@uni.test>",
        "Datum: Freitag, 20. November 2026 um 10:00",
        "Betreff: Sprechstunde",
        "An: lea@uni.test",
        "Cc: kurs@uni.test",
        "",
        "Die Sprechstunde ist verschoben.",
      ].join("\n"),
    );
    expect(draft.inReplyTo).toBeUndefined();
  });
});
