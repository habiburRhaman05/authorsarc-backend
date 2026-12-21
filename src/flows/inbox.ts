import type { AppContext } from "../context.ts";
import { getAuthor, recordEvent } from "../db/authors.ts";
import type { Author } from "../db/schema.ts";
import { DashboardError } from "./siteEditor.ts";

/* Author inbox: the conversations (email / SMS with fans) in the author's own GHL sub-account.
   Every call is scoped to the signed-in author's locationId, and a conversation is only opened
   or answered after checking it belongs to that sub-account. */

const NOT_READY = "Conversations are not switched on yet. Please try again later.";

async function inboxAuthor(app: AppContext, email: string): Promise<Author & { locationId: string }> {
  const author = await getAuthor(app.db, email);
  if (!author) throw new DashboardError(404, "Author not found.");
  if (!author.locationId) throw new DashboardError(409, "Your website is still being set up.");
  return author as Author & { locationId: string };
}

/** GHL errors (missing scope, outage) become one friendly message; our own errors pass through. */
async function friendly<T>(app: AppContext, email: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DashboardError) throw error;
    app.log.warn({ email, message: error instanceof Error ? error.message : String(error) }, "inbox request failed");
    throw new DashboardError(503, NOT_READY);
  }
}

export async function listInbox(app: AppContext, email: string, query?: string) {
  const author = await inboxAuthor(app, email);
  const q = query?.trim().slice(0, 100) || undefined;
  return friendly(app, email, async () => ({
    conversations: await app.ghl.listConversations(author.locationId, { limit: 50, query: q }, { flow: "inbox", email }),
  }));
}

async function ownConversation(app: AppContext, author: Author & { locationId: string }, id: string) {
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(id)) throw new DashboardError(400, "bad conversation id");
  const conversation = await app.ghl.getConversation(author.locationId, id, { flow: "inbox", email: author.email });
  if (!conversation || conversation.locationId !== author.locationId) throw new DashboardError(404, "Conversation not found.");
  return conversation;
}

export async function readConversation(app: AppContext, email: string, id: string) {
  const author = await inboxAuthor(app, email);
  return friendly(app, email, async () => {
    const conversation = await ownConversation(app, author, id);
    const messages = await app.ghl.listMessages(author.locationId, conversation.id, { flow: "inbox", email });
    return { id: conversation.id, messages };
  });
}

export async function markConversationRead(app: AppContext, email: string, id: string) {
  const author = await inboxAuthor(app, email);
  return friendly(app, email, async () => {
    const conversation = await ownConversation(app, author, id);
    await app.ghl.markConversationRead(author.locationId, conversation.id, { flow: "inbox", email });
    return { ok: true };
  });
}

export async function replyToConversation(app: AppContext, email: string, id: string, rawText: unknown) {
  const text = typeof rawText === "string" ? rawText.trim() : "";
  if (text === "") throw new DashboardError(400, "Write a message first.");
  if (text.length > 5000) throw new DashboardError(400, "That message is too long (5000 characters max).");
  const author = await inboxAuthor(app, email);
  return friendly(app, email, async () => {
    const conversation = await ownConversation(app, author, id);
    const messages = await app.ghl.listMessages(author.locationId, conversation.id, { flow: "inbox", email });
    // Answer the same way the fan wrote: SMS if their last message was a text, otherwise email.
    const lastInbound = [...messages].reverse().find((m) => m.direction === "inbound");
    const type = /SMS/i.test(lastInbound?.type ?? "") ? "SMS" : "Email";
    await app.ghl.sendMessage(
      author.locationId,
      { contactId: conversation.contactId, type, text, subject: `A message from ${author.name ?? "your author"}` },
      { flow: "inbox", email },
    );
    await recordEvent(app.db, email, "inbox_reply", { conversation: conversation.id, type });
    return { ok: true, type };
  });
}
