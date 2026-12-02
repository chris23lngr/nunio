import { getCACertificates, setDefaultCACertificates } from "node:tls";
import type { ExecutorResult } from "@nunio/delegation";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { READ_TIMEOUT_MS } from "../reads.js";
import { createCertificate } from "../testing/certificate.js";
import type { FakeMailServer, MailAccount, SeedMail } from "../testing.js";
import { startFakeMailServer } from "../testing.js";
import { openEmailReads } from "./reads.js";
import type { SendingMailbox } from "./writes.js";
import { previewEmail, writeEmail } from "./writes.js";

let mail: FakeMailServer;
const defaultCAs = getCACertificates("default");
const password = "richtig";
let accounts = 0;

beforeAll(async () => {
  const certificate = createCertificate(["DNS:mail.uni.test"]);
  mail = await startFakeMailServer({
    tls: { ...certificate, hostname: "mail.uni.test" },
  });
  setDefaultCACertificates([...defaultCAs, mail.ca]);
}, 180_000);

afterAll(async () => {
  setDefaultCACertificates(defaultCAs);
  await mail?.stop();
});

/** Resolves the fake's host name to the loopback address the container is published on. */
const lookup = async () => [{ address: "127.0.0.1", family: 4 }];

/** Fresh mailboxes, so each test sees only its own mail: the student's, with a Sent folder, and others'. */
async function mailboxes(...others: string[]) {
  accounts += 1;
  const student = await mail.createAccount(
    `student${accounts}@uni.test`,
    password,
  );
  await mail.createFolder(student, "Sent");
  const people = await Promise.all(
    others.map((name) =>
      mail.createAccount(`${name}${accounts}@uni.test`, password),
    ),
  );
  return { student, people };
}

/** The student's mailbox as nunio sends from it. */
const sendingFrom = (
  student: MailAccount,
  mailbox: Partial<SendingMailbox> = {},
): SendingMailbox => ({
  username: student.address,
  password: student.password,
  address: student.address,
  imap: { host: "mail.uni.test", port: mail.imap.implicitTls.port },
  smtp: { host: "mail.uni.test", port: mail.smtp.implicitTls.port },
  folders: ["INBOX"],
  filesOwnSentCopy: false,
  ...mailbox,
});

async function write(
  mailbox: SendingMailbox,
  tool: string,
  args: Record<string, unknown>,
) {
  return writeEmail(async () => mailbox, tool, args, {
    fakes: true,
    lookup,
    signal: AbortSignal.timeout(20_000),
  });
}

/** The id `email.search` gives the only mail in `folder`. */
async function idIn(student: MailAccount, folder = "INBOX") {
  const reads = openEmailReads(
    async () => ({
      username: student.address,
      password: student.password,
      imap: { host: "mail.uni.test", port: mail.imap.implicitTls.port },
      folders: [folder],
    }),
    { fakes: true, lookup, timeoutMs: READ_TIMEOUT_MS },
  );
  try {
    const result = await reads.read(
      "email.search",
      { folder },
      { signal: new AbortController().signal },
    );
    const [hit] = JSON.parse(result.text.split("\n").slice(1, -1).join("\n"));
    return (hit as { id: string }).id;
  } finally {
    await reads.close();
  }
}

/** A delivered mail's header value, unfolded. */
const header = (source: string, name: string) =>
  source
    .slice(0, source.indexOf("\r\n\r\n"))
    .replace(/\r\n[ \t]+/g, " ")
    .split("\r\n")
    .find((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`))
    ?.slice(name.length + 1)
    .trim();

const messageIdOf = (result: ExecutorResult) =>
  (result as { effect: { messageId: string } }).effect.messageId;

const lecture: SeedMail = {
  from: "Prof. Lenz <lenz@uni.test>",
  to: "student@uni.test",
  subject: "Sprechstunde",
  text: "Die Sprechstunde ist verschoben.",
  messageId: "<sprechstunde@uni.test>",
  references: "<erste@uni.test>",
};

describe("email.send", () => {
  it("delivers the mail once and APPENDs the same bytes to Sent, read", async () => {
    const {
      student,
      people: [lenz, tutor],
    } = await mailboxes("lenz", "tutor");

    const result = await write(sendingFrom(student), "email.send", {
      to: [lenz!.address],
      bcc: [tutor!.address],
      subject: "Treffen",
      body: "Können wir uns Donnerstag treffen?",
    });

    expect(result).toMatchObject({ status: "done" });
    expect((result as { result: string }).result).toMatch(
      /^Sent\. A copy is in the student's Sent folder\./,
    );
    const messageId = messageIdOf(result);
    const [delivered, ...more] = await mail.messages(lenz!, "INBOX");
    expect(more).toEqual([]);
    expect(header(delivered!.source, "Message-ID")).toBe(messageId);
    expect(header(delivered!.source, "From")).toBe(student.address);
    expect(header(delivered!.source, "Bcc")).toBeUndefined();
    // The blind copy reached its recipient too.
    expect(await mail.messages(tutor!, "INBOX")).toHaveLength(1);
    const [copy, ...copies] = await mail.messages(student, "Sent");
    expect(copies).toEqual([]);
    expect(copy!.flags).toContain("\\Seen");
    expect(header(copy!.source, "Message-ID")).toBe(messageId);
    // The same bytes: the delivered mail only gains the server's trace headers above them, and SMTP takes the last
    // line break as part of its end of data.
    const sent = delivered!.source.slice(
      delivered!.source.indexOf(`From: ${student.address}`),
    );
    expect(sent.trimEnd()).toBe(copy!.source.trimEnd());
  });

  it("APPENDs no copy for a provider that files its own", async () => {
    const {
      student,
      people: [lenz],
    } = await mailboxes("lenz");

    const result = await write(
      sendingFrom(student, { filesOwnSentCopy: true }),
      "email.send",
      { to: [lenz!.address], subject: "Treffen", body: "Donnerstag?" },
    );

    expect((result as { result: string }).result).toMatch(
      /^Sent\. The mail provider files the copy in Sent itself\./,
    );
    expect(await mail.messages(lenz!, "INBOX")).toHaveLength(1);
    expect(await mail.messages(student, "Sent")).toEqual([]);
  });

  it("is done when the Sent copy can't be saved, and its result says so", async () => {
    const {
      student,
      people: [lenz],
    } = await mailboxes("lenz");

    // The IMAP server can't be reached for the APPEND.
    const result = await write(
      sendingFrom(student, { imap: { host: "mail.uni.test", port: 1 } }),
      "email.send",
      { to: [lenz!.address], subject: "Treffen", body: "Donnerstag?" },
    );

    expect(result).toMatchObject({ status: "done" });
    expect((result as { result: string }).result).toMatch(
      /^Sent\. nunio could not confirm a copy in the student's Sent folder; the mail was sent all the same\./,
    );
    expect(await mail.messages(lenz!, "INBOX")).toHaveLength(1);
    expect(await mail.messages(student, "Sent")).toEqual([]);
  });

  it("refuses an attachment, a display name, or another sender, and sends nothing", async () => {
    const {
      student,
      people: [lenz],
    } = await mailboxes("lenz");

    for (const args of [
      {
        to: [lenz!.address],
        subject: "Abgabe",
        body: "Anbei.",
        attachments: ["Abgabe.pdf"],
      },
      {
        to: [`Prof. Lenz <${lenz!.address}>`],
        subject: "Abgabe",
        body: "Anbei.",
      },
      {
        to: [lenz!.address],
        subject: "Abgabe",
        body: "Anbei.",
        from: "rektor@uni.test",
      },
    ])
      expect(
        await write(sendingFrom(student), "email.send", args),
      ).toMatchObject({ status: "rejected", detail: "not_sent" });
    expect(await mail.messages(lenz!, "INBOX")).toEqual([]);
  });
});

describe("email.reply", () => {
  it("derives recipients, Re: and threading from the original, leaving it unread", async () => {
    const {
      student,
      people: [lenz, tutor],
    } = await mailboxes("lenz", "tutor");
    await mail.seed(student, "INBOX", {
      ...lecture,
      from: `Prof. Lenz <${lenz!.address}>`,
      to: student.address,
      cc: tutor!.address,
    });
    const messageId = await idIn(student);

    const result = await write(sendingFrom(student), "email.reply", {
      messageId,
      replyAll: true,
      body: "Danke für die Info!",
    });

    expect(result).toMatchObject({ status: "done" });
    const [delivered] = await mail.messages(lenz!, "INBOX");
    expect(header(delivered!.source, "To")).toBe(lenz!.address);
    expect(header(delivered!.source, "Cc")).toBe(tutor!.address);
    expect(header(delivered!.source, "Subject")).toBe("Re: Sprechstunde");
    expect(header(delivered!.source, "In-Reply-To")).toBe(
      "<sprechstunde@uni.test>",
    );
    expect(header(delivered!.source, "References")).toBe(
      "<erste@uni.test> <sprechstunde@uni.test>",
    );
    expect(await mail.messages(tutor!, "INBOX")).toHaveLength(1);
    const [original] = await mail.messages(student, "INBOX");
    expect(original!.flags).not.toContain("\\Seen");
  });

  it("previews the recipients and subject it will send to, for the card", async () => {
    const {
      student,
      people: [lenz],
    } = await mailboxes("lenz");
    await mail.seed(student, "INBOX", {
      ...lecture,
      from: `Prof. Lenz <${lenz!.address}>`,
      to: student.address,
    });

    const preview = await previewEmail(
      async () => sendingFrom(student),
      "email.reply",
      { messageId: await idIn(student), replyAll: false, body: "Danke!" },
      { fakes: true, lookup },
    );

    expect(preview).toEqual({
      to: [lenz!.address],
      cc: [],
      subject: "Re: Sprechstunde",
      body: null,
      attachments: [],
    });
  });

  it("gives message_not_found for a mail outside the picked folders, or made stale, and sends nothing", async () => {
    const {
      student,
      people: [lenz],
    } = await mailboxes("lenz");
    await mail.createFolder(student, "Privat");
    await mail.seed(student, "Privat", {
      ...lecture,
      from: lenz!.address,
      to: student.address,
    });
    const id = await idIn(student, "Privat");
    await mail.recreateFolder(student, "Privat");
    await mail.seed(student, "Privat", {
      ...lecture,
      from: lenz!.address,
      to: student.address,
    });

    // Privat isn't picked; once picked, the id is stale.
    for (const folders of [["INBOX"], ["INBOX", "Privat"]]) {
      const result = await write(
        sendingFrom(student, { folders }),
        "email.reply",
        { messageId: id, replyAll: false, body: "Danke!" },
      );
      expect(result).toMatchObject({ status: "rejected", detail: "not_sent" });
      expect((result as { result: string }).result).toMatch(
        /^message_not_found/,
      );
    }
    expect(await mail.messages(lenz!, "INBOX")).toEqual([]);
  });
});

describe("email.forward", () => {
  it("passes on the original's attachments unchanged, below the note", async () => {
    const {
      student,
      people: [tutor],
    } = await mailboxes("tutor");
    const slides = Buffer.from("%PDF-1.4\nFolien zur Woche 3\n");
    await mail.seed(student, "INBOX", {
      ...lecture,
      to: student.address,
      attachments: [{ filename: "Folien.pdf", content: slides }],
    });

    const args = {
      messageId: await idIn(student),
      to: [tutor!.address],
      note: "Zur Info.",
    };
    const preview = await previewEmail(
      async () => sendingFrom(student),
      "email.forward",
      args,
      { fakes: true, lookup },
    );
    const result = await write(sendingFrom(student), "email.forward", args);

    expect(result).toMatchObject({ status: "done" });
    const [delivered] = await mail.messages(tutor!, "INBOX");
    expect(header(delivered!.source, "Subject")).toBe("Fwd: Sprechstunde");
    expect(delivered!.source).toContain("filename=Folien.pdf");
    expect(delivered!.source).toContain(slides.toString("base64"));
    expect(delivered!.source).toContain("Zur Info.");
    expect(delivered!.source).toContain("Die Sprechstunde ist verschoben.");
    // The card showed the whole body and the attachment that went out.
    expect(preview).toMatchObject({
      to: [tutor!.address],
      subject: "Fwd: Sprechstunde",
      attachments: ["Folien.pdf"],
    });
    expect(preview!.body).toMatch(
      /^Zur Info\.\n\n---------- Weitergeleitete Nachricht ----------\n[\s\S]*Die Sprechstunde ist verschoben\./,
    );
  });
});
