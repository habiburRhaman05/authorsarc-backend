import type { AppContext } from "../../context.ts";
import { authorOf } from "../authors/authors.lookup.ts";
import { cancelAuthor } from "./lifecycle.service.ts";

export async function cancelMySubscription(app: AppContext, email: string) {
  await authorOf(app, email);
  await cancelAuthor(app, email);
  return { billingStatus: "cancelled" };
}
