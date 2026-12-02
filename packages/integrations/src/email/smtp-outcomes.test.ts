import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { SMTPServer } from "smtp-server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { testCertificate } from "../testing/certificate.js";
import type { SmtpFault, SmtpFaultServer } from "../testing.js";
import { startSmtpFaultServer } from "../testing.js";
import type { SendingMailbox } from "./writes.js";
import { writeEmail } from "./writes.js";

const defaultCAs = getCACertificates("default");
let server: SmtpFaultServer | undefined;

beforeAll(() => {
  // The fault server's certificate is for localhost, under the fakes' shared CA.
  setDefaultCACertificates([...defaultCAs, testCertificate().ca]);
});

afterAll(() => {
  setDefaultCACertificates(defaultCAs);
});

afterEach(async () => {
  await server?.stop();
  server = undefined;
});

const lookup = async () => [{ address: "127.0.0.1", family: 4 }];

const mail = {
  to: ["lenz@uni.test"],
  subject: "Abgabe",
  body: "Anbei meine Abgabe.",
};

/** A mailbox sending through `port` on localhost, whose IMAP server can't be reached. */
const mailboxAt = (port: number): SendingMailbox => ({
  username: "lea@uni.test",
  password: "richtig",
  address: "lea@uni.test",
  imap: { host: "localhost", port: 1 },
  smtp: { host: "localhost", port },
  folders: ["INBOX"],
  filesOwnSentCopy: false,
});

/** `email.send` through an SMTP server that fails with `fault`, within `ms` of the gate's time. */
async function send(fault: SmtpFault, ms = 10_000) {
  server = await startSmtpFaultServer(fault, { implicitTls: true });
  const refusals: string[] = [];
  const mailbox = mailboxAt(server.port);
  const result = await writeEmail(async () => mailbox, "email.send", mail, {
    fakes: true,
    lookup,
    signal: AbortSignal.timeout(ms),
    answerTimeoutMs: 3_000,
    refused: async (used) => {
      refusals.push(used.password);
    },
  });
  return { result, refusals };
}

describe("sending through SMTP", () => {
  it("is done with the Message-ID on 250, and notes a Sent copy it couldn't save", async () => {
    const { key, cert } = testCertificate();
    const received: string[] = [];
    const accepting = new SMTPServer({
      secure: true,
      key,
      cert,
      logger: false,
      onAuth: (_auth, _session, callback) => callback(null, { user: "lea" }),
      onData: (stream, _session, callback) => {
        const chunks: Buffer[] = [];
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.on("end", () => {
          received.push(Buffer.concat(chunks).toString("utf8"));
          callback();
        });
      },
    });
    await new Promise<void>((resolve) =>
      accepting.listen(0, "127.0.0.1", resolve),
    );
    const { port } = accepting.server.address() as { port: number };
    try {
      const result = await writeEmail(
        async () => mailboxAt(port),
        "email.send",
        mail,
        { fakes: true, lookup, signal: AbortSignal.timeout(10_000) },
      );

      expect(received).toHaveLength(1);
      const messageId = received[0]!.match(/^Message-ID: (<[^>]+>)$/m)?.[1];
      expect(result).toMatchObject({ status: "done", effect: { messageId } });
      const text = (result as { result: string }).result;
      expect(text).toMatch(
        /^Sent\. nunio could not confirm a copy in the student's Sent folder; the mail was sent all the same\.\n<<<BEGIN untrusted/,
      );
      expect(text).toContain(messageId);
    } finally {
      await new Promise<void>((resolve) => accepting.close(() => resolve()));
    }
  });

  it("fails as not sent when the server rejects the mail before DATA, its answer fenced", async () => {
    const { result } = await send("reject-before-data");

    expect(result).toMatchObject({ status: "rejected", detail: "not_sent" });
    const text = (result as { result: string }).result;
    expect(text).toMatch(
      /^The mail server refused the mail\. Nothing was sent\./,
    );
    expect(text).toMatch(
      /<<<BEGIN untrusted [0-9a-f]{16}>>>\n550[\s\S]*<<<END untrusted/,
    );
  });

  it("fails as not sent when the connection is refused", async () => {
    expect((await send("refuse-connection")).result).toEqual({
      status: "rejected",
      detail: "not_sent",
      result: "The mail server could not be reached. Nothing was sent.",
    });
  });

  it("is Unconfirmed when the server takes DATA and never answers 250", async () => {
    expect((await send("no-reply-after-data", 1_500)).result).toEqual({
      status: "ambiguous",
    });
  });

  it("is Unconfirmed when the server answers the message with anything but 250", async () => {
    expect((await send("reject-after-data")).result).toEqual({
      status: "ambiguous",
    });
  });

  it("is Unconfirmed when the connection drops after DATA", async () => {
    expect((await send("drop-after-data")).result).toEqual({
      status: "ambiguous",
    });
  });

  it("needs reconnection when the server refuses the stored login, and tells the Connection", async () => {
    const { result, refusals } = await send("refuse-login");

    expect(result).toEqual({
      status: "rejected",
      detail: "needs_reconnection",
      result:
        "The mail server refused the Connection's login; the student must reconnect it. Nothing was sent.",
    });
    expect(refusals).toEqual(["richtig"]);
  });

  it("sends nothing once the gate's time ran out before the message went out", async () => {
    expect((await send("no-reply-after-data", 0)).result).toMatchObject({
      status: "rejected",
      detail: "not_sent",
    });
  });
});
