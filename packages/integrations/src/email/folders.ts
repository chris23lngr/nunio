/**
 * Which of a mailbox's folders nunio reads. Folder names are written by whoever controls the mailbox's server-side
 * rules or shares, and `email.search` names them in its tool definition, outside any fence (#263, #265). So nunio
 * offers, lists and reads only names fit for that: the student's own folders, short, with nothing that breaks a line.
 */

/** The longest folder name nunio offers. */
const MAX_FOLDER_NAME = 80;

/** Control, format (such as bidi overrides) and line or paragraph separator characters. */
const UNFIT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * Whether nunio may offer and read a folder: its name has no control or format characters and at most 80 of them, and
 * it isn't under `foreign`, the prefixes of the server's other users' and shared namespaces.
 */
export function isReadableFolder(
  path: string,
  foreign: readonly string[] = [],
): boolean {
  return (
    path.length <= MAX_FOLDER_NAME &&
    !UNFIT.test(path) &&
    !foreign.some((prefix) => prefix !== "" && path.startsWith(prefix))
  );
}

/** The picked folders nunio reads, in the student's order. */
export const readableFolders = (folders: readonly string[]) =>
  folders.filter((folder) => isReadableFolder(folder));

/** The folder `email.search` searches when the model names none: the inbox if picked, else the first picked. */
export const defaultFolder = (readable: readonly string[]) =>
  readable.includes("INBOX") ? "INBOX" : readable[0];

interface Definition {
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * A tool's pinned definition as a Connection offers it. Email's search names only the picked folders nunio reads, so
 * the model can name no other, and its default says which one it is; every other tool is offered as pinned.
 */
export function offeredDefinition(
  connection: { kind: string; folders: readonly string[] },
  tool: { name: string; definition: Definition },
): Definition {
  if (connection.kind !== "email" || tool.name !== "email.search")
    return tool.definition;
  const readable = readableFolders(connection.folders);
  const properties = (tool.definition.inputSchema.properties ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  return {
    ...tool.definition,
    inputSchema: {
      ...tool.definition.inputSchema,
      properties: {
        ...properties,
        folder: {
          ...properties.folder,
          enum: readable,
          ...(defaultFolder(readable) === "INBOX"
            ? {}
            : {
                description:
                  "The folder to search. Defaults to the first one listed.",
              }),
        },
      },
    },
  };
}
