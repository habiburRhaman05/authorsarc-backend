import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { socialUrl } from "./links.ts";

describe("social links", () => {
  it("turns every way an author types a link into a full https link", () => {
    assert.equal(socialUrl("Social Facebook", "https://www.facebook.com/me"), "https://www.facebook.com/me");
    assert.equal(socialUrl("Social Facebook", "http://facebook.com/me"), "https://facebook.com/me");
    assert.equal(socialUrl("Social Facebook", "www.facebook.com/myname"), "https://www.facebook.com/myname");
    assert.equal(socialUrl("Social Instagram", "@coach.kanchan"), "https://www.instagram.com/coach.kanchan");
    assert.equal(socialUrl("Social X", "coachkanchan"), "https://x.com/coachkanchan");
    assert.equal(socialUrl("Social YouTube", "@chan"), "https://www.youtube.com/@chan");
    assert.equal(socialUrl("Social Tiktok", "chan"), "https://www.tiktok.com/@chan");
    assert.equal(socialUrl("Social Website", "www.tidi.com"), "https://www.tidi.com");
    assert.equal(socialUrl("Social Website", ""), "");
  });
});
