import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyPages } from "./page-links.service.ts";

const pages = (names: string[]) => names.map((name, i) => ({ id: `p${i}`, name }));

describe("page links", () => {
  it("Creative: every template page is recognised by its name", () => {
    const found = classifyPages(
      pages([
        "AuthorsARC-Creative-Home",
        "AuthorARC-Creative-About-The-Author",
        "AuthorsARC-Creative-About-The-Book",
        "AuthorsARC-Creative-Contact",
        "AuthorsARC-Creative-Privacy-Policy",
        "AuthorsARC-Creative-Terms",
        "books",
      ]),
    );
    assert.deepEqual(found, { home: "p0", aboutAuthor: "p1", aboutBook: "p2", contact: "p3", privacy: "p4", terms: "p5", books: "p6" });
  });

  it("a home page with no 'home' in its name is the first page that is nothing else", () => {
    const found = classifyPages(pages(["AuthorsARC Bold", "AuthorsARC Bold About Author", "AuthorsARC Bold About Book", "AuthorsARC Bold Contact", "Books"]));
    assert.equal(found.home, "p0");
    assert.equal(found.aboutAuthor, "p1");
    assert.equal(found.aboutBook, "p2");
    assert.equal(found.books, "p4");
  });

  it("Bold: a reviews page and one combined legal page", () => {
    const found = classifyPages(pages(["AuthorsARC Bold", "Bold Reviews", "Bold Policy and Terms Conditions", "Bold Books"]));
    assert.deepEqual(found, { home: "p0", reviews: "p1", terms: "p2", privacy: "p2", books: "p3" });
  });

  it("Bold copy: old pages are skipped, and a single legal page fills both links", () => {
    const found = classifyPages(pages(["Bold About Book - old design (unused)", "Home Clone", "Buy the Book Clone", "About the Books Clone", "Privacy-policy"]));
    assert.deepEqual(found, { home: "p1", books: "p2", aboutBook: "p3", privacy: "p4", terms: "p4" });
  });

  it("pages that are missing are simply left out", () => {
    assert.deepEqual(classifyPages(pages(["Home", "Contact"])), { home: "p0", contact: "p1" });
  });
});
