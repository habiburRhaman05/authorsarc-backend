import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { affiliateLink, isAmazonUrl, tagAmazonUrl } from "./amazon.ts";

const redirects = (map: Record<string, string>) => async (url: string) => ({
  status: map[url] ? 301 : 200,
  headers: { get: (name: string) => (name === "location" ? (map[url] ?? null) : null) },
});

describe("amazon affiliate links", () => {
  it("tags amazon links and replaces someone else's tag", () => {
    assert.equal(tagAmazonUrl("https://www.amazon.com/dp/B0ABCDEFGH"), "https://www.amazon.com/dp/B0ABCDEFGH?tag=authorsarc-20");
    assert.equal(tagAmazonUrl("https://www.amazon.co.uk/dp/B0ABCDEFGH?ref=x&tag=other-21"), "https://www.amazon.co.uk/dp/B0ABCDEFGH?ref=x&tag=authorsarc-20");
    assert.equal(tagAmazonUrl("http://amazon.de/dp/B0ABCDEFGH"), "https://amazon.de/dp/B0ABCDEFGH?tag=authorsarc-20");
  });

  it("the demo search link from the client keeps working and keeps the tag", () => {
    const demo = "https://www.amazon.com/s?k=demo+book+test+author&i=stripbooks&tag=authorsarc-20";
    assert.equal(tagAmazonUrl(demo), demo);
  });

  it("leaves other sites alone and does not mistake look-alikes for Amazon", () => {
    assert.equal(tagAmazonUrl("https://example.com/amazon.com/dp/1"), "https://example.com/amazon.com/dp/1");
    assert.equal(isAmazonUrl("https://amazon.com.evil.com/x"), false);
    assert.equal(isAmazonUrl("https://notamazon.com/x"), false);
    assert.equal(isAmazonUrl("https://smile.amazon.com/x"), true);
    assert.equal(isAmazonUrl("https://a.co/d/abc"), true);
  });

  it("short links are followed to the real page and tagged", async () => {
    const fetchImpl = redirects({ "https://amzn.to/3abc": "https://www.amazon.com/dp/B0ABCDEFGH?ref_=x" });
    assert.equal(await affiliateLink("https://amzn.to/3abc", { title: "T" }, "authorsarc-20", fetchImpl), "https://www.amazon.com/dp/B0ABCDEFGH?ref_=x&tag=authorsarc-20");
  });

  it("a short link that cannot be followed becomes a tagged search (ISBN first, then title)", async () => {
    const dead = redirects({});
    assert.equal(await affiliateLink("https://a.co/d/xyz", { isbn: "978-0-14-312774-1", title: "T" }, "authorsarc-20", dead), "https://www.amazon.com/s?k=9780143127741&tag=authorsarc-20");
    assert.equal(await affiliateLink("https://amzn.eu/d/xyz", { title: "My Book" }, "authorsarc-20", dead), "https://www.amazon.com/s?k=My%20Book&tag=authorsarc-20");
    const boom = async () => { throw new Error("network"); };
    assert.equal(await affiliateLink("https://amzn.to/1", { title: "My Book" }, "authorsarc-20", boom), "https://www.amazon.com/s?k=My%20Book&tag=authorsarc-20");
  });

  it("never follows a short link to another site", async () => {
    const fetchImpl = redirects({ "https://amzn.to/evil": "https://evil.example.com/steal" });
    assert.equal(await affiliateLink("https://amzn.to/evil", { title: "T" }, "authorsarc-20", fetchImpl), "https://www.amazon.com/s?k=T&tag=authorsarc-20");
  });

  it("non-Amazon and empty input pass through", async () => {
    assert.equal(await affiliateLink("https://www.bookshop.org/b/1", {}), "https://www.bookshop.org/b/1");
    assert.equal(await affiliateLink("", {}), "");
  });
});
