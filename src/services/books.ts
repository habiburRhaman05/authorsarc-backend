export interface BookFacts {
  google: {
    categories: string;
    publisher: string;
    publishedDate: string;
    pageCount: string;
    description: string;
    thumbnail: string;
  };
  openLibrary: {
    publisher: string;
    publishDate: string;
    pages: string;
    subjects: string;
    description: string;
  };
  /** True when Open Library has a cover image for this ISBN. */
  openLibraryCover: boolean;
}

/** What the get-started form can pre-fill from an ISBN. */
export interface BookDetails {
  found: boolean;
  title: string;
  subtitle: string;
  authors: string;
  publisher: string;
  publishedDate: string;
  description: string;
  genre: string;
  coverUrl: string;
  pages: string;
}

export interface BookService {
  lookup(isbn: string, title: string): Promise<BookFacts>;
  details(isbn: string): Promise<BookDetails>;
}

const str = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(str).filter(Boolean).join(", ");
  return "";
};

async function getJson(fetchImpl: typeof fetch, url: string, timeoutMs: number): Promise<any | undefined> {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/json" } });
    if (!response.ok) return undefined;
    return await response.json();
  } catch {
    return undefined;
  }
}

export function createBookService(fetchImpl: typeof fetch = fetch): BookService {
  return {
    async details(isbnRaw) {
      const isbn = isbnRaw.replace(/[\s-]/g, "");
      const empty: BookDetails = { found: false, title: "", subtitle: "", authors: "", publisher: "", publishedDate: "", description: "", genre: "", coverUrl: "", pages: "" };
      if (!/^(\d{9}[\dXx]|\d{13})$/.test(isbn)) return empty;
      const [google, edition] = await Promise.all([
        getJson(fetchImpl, `https://www.googleapis.com/books/v1/volumes?maxResults=1&q=isbn:${isbn}`, 15_000),
        getJson(fetchImpl, `https://openlibrary.org/isbn/${isbn}.json`, 15_000),
      ]);
      const info = google?.items?.[0]?.volumeInfo ?? {};
      const title = str(info.title) || str(edition?.title);
      if (title === "") return empty;
      const thumb = str(info.imageLinks?.thumbnail).replace("http://", "https://").replace("&edge=curl", "");
      return {
        found: true,
        title,
        subtitle: str(info.subtitle) || str(edition?.subtitle),
        authors: str(info.authors),
        publisher: str(info.publisher) || str(edition?.publishers?.[0]),
        publishedDate: str(info.publishedDate) || str(edition?.publish_date),
        description: str(info.description),
        genre: str(info.categories),
        coverUrl: thumb || `https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg`,
        pages: str(info.pageCount) || str(edition?.number_of_pages),
      };
    },
    async lookup(isbnRaw, title) {
      const isbn = isbnRaw.replaceAll("-", "").trim();

      const googleQuery = isbn !== "" ? `isbn:${isbn}` : `intitle:${encodeURIComponent(title)}`;
      const googleBody = await getJson(
        fetchImpl,
        `https://www.googleapis.com/books/v1/volumes?maxResults=1&q=${googleQuery}`,
        40_000,
      );
      const info = googleBody?.items?.[0]?.volumeInfo ?? {};

      let openLibraryCover = false;
      let edition: any;
      let work: any;
      if (isbn !== "") {
        try {
          const cover = await fetchImpl(`https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg?default=false`, {
            signal: AbortSignal.timeout(20_000),
          });
          openLibraryCover = cover.status === 200;
          await cover.body?.cancel();
        } catch {
          openLibraryCover = false;
        }
        edition = await getJson(fetchImpl, `https://openlibrary.org/isbn/${isbn}.json`, 25_000);
        const workKey = str(edition?.works?.[0]?.key).split("/").pop();
        if (workKey) work = await getJson(fetchImpl, `https://openlibrary.org/works/${encodeURIComponent(workKey)}.json`, 25_000);
      }

      return {
        google: {
          categories: str(info.categories),
          publisher: str(info.publisher),
          publishedDate: str(info.publishedDate),
          pageCount: str(info.pageCount),
          description: str(info.description),
          thumbnail: str(info.imageLinks?.thumbnail).replace("http://", "https://").replace("&edge=curl", ""),
        },
        openLibrary: {
          publisher: str(edition?.publishers?.[0]),
          publishDate: str(edition?.publish_date),
          pages: str(edition?.number_of_pages ?? edition?.pagination),
          subjects: str(work?.subjects),
          description: str(work?.description?.value ?? work?.description),
        },
        openLibraryCover,
      };
    },
  };
}
