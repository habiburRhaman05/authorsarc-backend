import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { HOUR, MINUTE, rateLimit } from "../../shared/http/rate-limit.ts";
import { bodyOf } from "../../shared/http/request.ts";
import { parseBody } from "../../shared/http/validation.ts";
import { bearer, guards } from "../auth/auth.guard.ts";
import { signOutOthers } from "../auth/auth.service.ts";
import { receiveFile } from "../media/media.files.ts";
import { changeEmail, getProfile, profileDetails, updateProfile } from "./profile.service.ts";

/** /api/admin/profile: every team member's own details, whatever their role. */
export async function profileRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { anyStaff } = guards(app);
  const photoLimit = rateLimit(20, HOUR, "Too many uploads. Try again in a little while.");
  const emailLimit = rateLimit(10, 15 * MINUTE, "Too many attempts. Try again in a few minutes.");

  server.get("/profile", anyStaff((user) => getProfile(app, user)));
  server.put("/profile", anyStaff(async (user, request) => updateProfile(app, user, parseBody(profileDetails, request))));
  server.post("/profile/photo", anyStaff(async (user, request) => {
    photoLimit(user.email);
    const { url } = await receiveFile(app, request, { kinds: ["image"], by: user.email });
    return updateProfile(app, user, { photoUrl: url });
  }));
  server.delete("/profile/photo", anyStaff((user) => updateProfile(app, user, { photoUrl: null })));
  server.put("/profile/email", anyStaff(async (user, request) => {
    emailLimit(String(user.id));
    return changeEmail(app, user, bodyOf(request), bearer(request) ?? "");
  }));
  server.post("/profile/sign-out-others", anyStaff(async (user, request) => ({ signedOut: await signOutOthers(app.db, user.id, bearer(request) ?? "") })));
}
