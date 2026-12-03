import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addDays, longDate, todayIn } from "./dates.ts";
import { accountUrl, linkToken, verifyLinkToken } from "./links.ts";
import { aiPart, amazonAffiliateLink, clean, extractAsin, firstOf, splitName } from "./text.ts";

const SECRET = "unit-test-secret-key-123456";

describe("signed links", () => {
  it("matches a fixed HMAC-SHA256 vector (same scheme as Make)", () => {
    assert.equal(linkToken("author@example.com", SECRET), "9408516d7c55761a6f3d00f4e7d64005");
  });
  it("ignores case and surrounding spaces in the email", () => {
    assert.equal(linkToken("  Author@Example.COM ", SECRET), linkToken("author@example.com", SECRET));
  });
  it("verifies only the right token for the right email", () => {
    const token = linkToken("author@example.com", SECRET);
    assert.equal(verifyLinkToken("author@example.com", token, SECRET), true);
    assert.equal(verifyLinkToken("other@example.com", token, SECRET), false);
    assert.equal(verifyLinkToken("author@example.com", token.replace(/.$/, "0"), SECRET), false);
    assert.equal(verifyLinkToken("author@example.com", "short", SECRET), false);
    assert.equal(verifyLinkToken("", token, SECRET), false);
    assert.equal(verifyLinkToken("author@example.com", undefined, SECRET), false);
  });
  it("builds the account link", () => {
    assert.equal(
      accountUrl("https://api.example.com/", "Author+x@Example.com", SECRET),
      `https://api.example.com/account?e=author%2Bx%40example.com&t=${linkToken("author+x@example.com", SECRET)}`,
    );
  });
});

describe("dates (America/New_York like Make)", () => {
  it("uses the New York calendar day, not UTC", () => {
    assert.equal(todayIn("America/New_York", new Date("2026-12-02T03:00:00Z")), "2026-12-01");
    assert.equal(todayIn("America/New_York", new Date("2026-12-02T15:00:00Z")), "2026-12-02");
  });
  it("adds days across month and year ends", () => {
    assert.equal(addDays("2026-12-02", 14), "2026-12-16");
    assert.equal(addDays("2026-12-25", 14), "2027-01-08");
    assert.equal(addDays("2026-03-01", -90), "2025-12-01");
  });
  it("formats long dates", () => {
    assert.equal(longDate("2026-12-02"), "December 2, 2026");
    assert.equal(longDate(""), "");
  });
});

describe("text helpers", () => {
  it("extracts a 10-character ASIN from the common Amazon URL shapes", () => {
    assert.equal(extractAsin("https://www.amazon.com/dp/B0ABCDEFGH?tag=x"), "B0ABCDEFGH");
    assert.equal(extractAsin("https://www.amazon.com/Some-Book/dp/B0ABCDEFGH/ref=sr_1_1"), "B0ABCDEFGH");
    assert.equal(extractAsin("https://www.amazon.com/gp/product/B0ABCDEFGH#reviews"), "B0ABCDEFGH");
    assert.equal(extractAsin("https://www.amazon.com/dp/TOOSHORT"), "");
    assert.equal(extractAsin("https://example.com/nothing"), "");
  });
  it("builds the affiliate link: product page when the ASIN is known, otherwise a search", () => {
    assert.equal(amazonAffiliateLink("B0ABCDEFGH", "", "T"), "https://www.amazon.com/dp/B0ABCDEFGH?tag=authorsarc-20");
    assert.equal(amazonAffiliateLink("", "978-1", "My Title"), "https://www.amazon.com/s?k=978-1&tag=authorsarc-20");
    assert.equal(amazonAffiliateLink("", "", "My Title"), "https://www.amazon.com/s?k=My%20Title&tag=authorsarc-20");
  });
  it("reads the numbered AI parts (1-based, trimmed, missing = empty)", () => {
    const ai = " one ||| two |||three";
    assert.equal(aiPart(ai, 1), "one");
    assert.equal(aiPart(ai, 2), "two");
    assert.equal(aiPart(ai, 3), "three");
    assert.equal(aiPart(ai, 7), "");
    assert.equal(aiPart(null, 1), "");
  });
  it("flattens form values (strings, arrays, file objects)", () => {
    assert.equal(firstOf("x"), "x");
    assert.equal(firstOf(["a", "b"]), "a");
    assert.equal(firstOf({ id1: { url: "https://f/x.png" } }), "https://f/x.png");
    assert.equal(firstOf(undefined), "");
    assert.equal(clean("  hi "), "hi");
  });
  it("splits names like Make (last name falls back to the first)", () => {
    assert.deepEqual(splitName("Jane Doe"), { first: "Jane", last: "Doe" });
    assert.deepEqual(splitName("Madonna"), { first: "Madonna", last: "Madonna" });
  });
});
