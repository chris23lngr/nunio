import { describe, expect, it } from "vitest";
import { packUids } from "./reads.js";

describe("a UID set", () => {
  it("goes out packed into ranges, whatever order the UIDs came in", () => {
    expect(packUids([3, 1, 2, 5, 7, 8, 9])).toBe("1:3,5,7:9");
    expect(packUids([42])).toBe("42");
    // Ten thousand UIDs with a few gaps stay a short line.
    const uids = Array.from({ length: 10_000 }, (_, n) => n + 1).filter(
      (uid) => uid % 2_500 !== 0,
    );
    expect(packUids(uids)).toBe("1:2499,2501:4999,5001:7499,7501:9999");
  });
});
