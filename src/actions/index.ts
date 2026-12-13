import { defineAction, ActionError } from 'astro:actions';
import { z } from 'astro:schema';
import { createAuth } from '../lib/auth';
import { ensureHandle, uniqueFontId, isAdminEmail, normalizeHandle, isValidHandle, RESERVED_HANDLES } from '../lib/util';
import { verifySfntChecksums } from '../lib/sfnt';
import { isOtf, isTtf, isWoff2 } from '../lib/fontsig';
import { imageExt, isPng, isJpeg, MIN_AVATAR_BYTES, MAX_AVATAR_BYTES, AVATAR_CONTENT_TYPE } from '../lib/imagesig';
import { stripImageMetadata, ImageMetadataError } from '../lib/image-metadata';
import { rateLimit } from '../lib/ratelimit';
import { editedFontMeta } from '../lib/fonts';
import { containsBannedWord } from '../lib/banned-words';
import { sendFeedbackEmail } from '../lib/email';
import { MAX_SOURCE_SHEETS, prepareSourceSheets, sourceSheetKeys, storeFontPublication, type PublicationObject } from '../lib/source-sheets';
import { mappingProblems } from '../lib/maker-checks';
import { buildFailureMessage } from '../lib/build-failure';
import { parseBugContext, formatBugContext, hasBugSubstance, MIN_BUG_SHEET_BYTES, MAX_BUG_SHEET_BYTES } from '../lib/bugreport';
import { submitMakerReview, setMakerReviewPurpose } from './reviews';
import { recordSessionEvent } from '../lib/analytics-session';

// Soft ban: a suspended account can still sign in and browse, but every mutation
// runs through here, so this one check makes the whole account read-only.
async function assertNotBanned(env: Env, userId: string) {
  const row = await env.DB.prepare('SELECT banned FROM "user" WHERE id = ?').bind(userId).first<{ banned: number }>();
  if (row?.banned) throw new ActionError({ code: 'FORBIDDEN', message: 'Your account is suspended.' });
}

// Mutations live here as Astro Actions (per the build brief).
async function requireUser(ctx: { locals: App.Locals; request: Request }) {
  const env = ctx.locals.runtime.env;
  const auth = createAuth(env);
  const session = await auth.api.getSession({ headers: ctx.request.headers });
  if (!session) throw new ActionError({ code: 'UNAUTHORIZED', message: 'Sign in first.' });
  await assertNotBanned(env, session.user.id);
  return { env, userId: session.user.id, email: session.user.email };
}

// Per-user rate limit on a named action; throws 429 when over budget.
async function limit(env: Env, who: string, action: string, max: number, windowSec: number) {
  const ok = await rateLimit(env.SESSION, `${action}:${who}`, max, windowSec);
  if (!ok) throw new ActionError({ code: 'TOO_MANY_REQUESTS', message: 'Slow down a moment and try again.' });
}

// Admins are configured via the ADMIN_EMAILS env (comma-separated). Used to gate
// the takedown action.
function isAdmin(env: Env, email: string | null | undefined): boolean {
  return isAdminEmail(env.ADMIN_EMAILS, email);
}

// A font is interactable (vote/favorite) only if it exists and is public, or
// the viewer owns it. Prevents voting/favoriting on others' private fonts.
async function assertInteractable(env: Env, fontId: string, userId: string) {
  const font = await env.DB.prepare('SELECT visibility, owner_id FROM fonts WHERE id = ?')
    .bind(fontId)
    .first<{ visibility: string; owner_id: string | null }>();
  if (!font) throw new ActionError({ code: 'NOT_FOUND', message: 'No such font.' });
  if (font.visibility === 'private' && font.owner_id !== userId) {
    throw new ActionError({ code: 'NOT_FOUND', message: 'No such font.' });
  }
}

const MAX_FONT_BYTES = 5 * 1024 * 1024;

export const server = {
  submitMakerReview,
  setMakerReviewPurpose,
  toggleVote: defineAction({
    input: z.object({ fontId: z.string().min(1) }),
    handler: async ({ fontId }, ctx) => {
      const { env, userId } = await requireUser(ctx);
      await limit(env, userId, 'vote', 120, 60);
      await assertInteractable(env, fontId, userId);
      const existing = await env.DB.prepare('SELECT 1 FROM votes WHERE user_id = ? AND font_id = ?')
        .bind(userId, fontId)
        .first();
      // Toggle, recount from the votes table, and read the fresh count all in one
      // atomic batch, so votes_count cannot drift and the returned number cannot
      // be stale from a racing toggle.
      const toggle = existing
        ? env.DB.prepare('DELETE FROM votes WHERE user_id = ? AND font_id = ?').bind(userId, fontId)
        : env.DB.prepare('INSERT OR IGNORE INTO votes (user_id, font_id) VALUES (?, ?)').bind(userId, fontId);
      const recount = env.DB
        .prepare('UPDATE fonts SET votes_count = (SELECT COUNT(*) FROM votes WHERE font_id = ?) WHERE id = ?')
        .bind(fontId, fontId);
      const read = env.DB.prepare('SELECT votes_count FROM fonts WHERE id = ?').bind(fontId);
      const results = await env.DB.batch<{ votes_count: number }>([toggle, recount, read]);
      const count = results[2]?.results?.[0]?.votes_count ?? 0;
      return { voted: !existing, count };
    },
  }),

  toggleFavorite: defineAction({
    input: z.object({ fontId: z.string().min(1) }),
    handler: async ({ fontId }, ctx) => {
      const { env, userId } = await requireUser(ctx);
      await limit(env, userId, 'fav', 120, 60);
      await assertInteractable(env, fontId, userId);
      const existing = await env.DB.prepare('SELECT 1 FROM favorites WHERE user_id = ? AND font_id = ?')
        .bind(userId, fontId)
        .first();
      if (existing) {
        await env.DB.prepare('DELETE FROM favorites WHERE user_id = ? AND font_id = ?').bind(userId, fontId).run();
      } else {
        await env.DB.prepare('INSERT OR IGNORE INTO favorites (user_id, font_id) VALUES (?, ?)')
          .bind(userId, fontId)
          .run();
      }
      return { favorited: !existing };
    },
  }),

  // Best-effort download counter, fired from the font page when a visitor clicks a
  // download link. Public (downloads need no account), so no requireUser. Deduped
  // per IP + font for an hour so reloads and clicking more than one format do not
  // inflate it, and only public fonts count. Never throws: the download proceeds
  // client-side regardless.
  countDownload: defineAction({
    input: z.object({ fontId: z.string().min(1) }),
    handler: async ({ fontId }, ctx) => {
      const env = ctx.locals.runtime.env;
      const ip = ctx.request.headers.get('cf-connecting-ip') || 'anon';
      const fresh = await rateLimit(env.SESSION, `dl:${ip}:${fontId}`, 1, 3600);
      if (fresh) {
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO funnel (day, event, meta, count)
             SELECT date('now'), 'library_download', '', 1 FROM fonts WHERE id = ? AND visibility = 'public'
             ON CONFLICT(day, event, meta) DO UPDATE SET count = count + 1`,
          ).bind(fontId),
          env.DB.prepare("UPDATE fonts SET downloads_count = downloads_count + 1 WHERE id = ? AND visibility = 'public'").bind(fontId),
        ]);
      }
      return { ok: true };
    },
  }),

  // Support / bug report from the /support form. Public (someone blocked by a bug
  // can still report it), rate-limited per IP, with a honeypot to drop bots. Sends
  // to the support inbox via Resend with the reporter's email as reply-to; never
  // blocks on the send result.
  submitFeedback: defineAction({
    accept: 'form',
    input: z.object({
      kind: z.enum(['bug', 'idea', 'other']).default('other'),
      message: z.string().min(1).max(2000),
      email: z.string().max(200).optional(),
      page: z.string().max(300).optional(),
      // honeypot: a hidden field a real user never fills, but a bot will
      website: z.string().max(200).optional(),
    }),
    handler: async (input, ctx) => {
      // a filled honeypot means a bot: pretend success so it does not retry
      if (input.website && input.website.trim()) return { ok: true };
      const env = ctx.locals.runtime.env;
      const ip = ctx.request.headers.get('cf-connecting-ip') || 'anon';
      await limit(env, ip, 'feedback', 5, 3600);
      // account context if signed in (never required: anonymous reports are allowed)
      let account: string | undefined;
      try {
        const auth = createAuth(env);
        const session = await auth.api.getSession({ headers: ctx.request.headers });
        if (session) account = session.user.email;
      } catch {
        /* stay anonymous on any auth error */
      }
      const replyTo = input.email && input.email.includes('@') ? input.email.trim() : undefined;
      await sendFeedbackEmail(env, {
        kind: input.kind,
        message: input.message.trim(),
        replyTo,
        page: input.page?.trim() || undefined,
        account,
      });
      return { ok: true };
    },
  }),

  // The in-maker bug report (ADR 0060). Like /support it needs no account, but it
  // carries the maker's own context (sanitized to a fixed set of bounded keys)
  // and, only when the person ticks the box, a downscaled copy of their sheet.
  // The report is stored for the admin queue first; the email is best-effort.
  submitBugReport: defineAction({
    accept: 'form',
    input: z.object({
      message: z.string().max(2000).optional(),
      email: z.string().max(200).optional(),
      context: z.string().max(8000).optional(),
      sheet: z.instanceof(File).optional(),
      // honeypot: a hidden field a real user never fills, but a bot will
      website: z.string().max(200).optional(),
    }),
    handler: async (input, ctx) => {
      if (input.website && input.website.trim()) return { ok: true };
      const env = ctx.locals.runtime.env;
      const ip = ctx.request.headers.get('cf-connecting-ip') || 'anon';
      await limit(env, ip, 'bugreport', 5, 3600);

      const message = (input.message || '').trim();
      const context = parseBugContext(input.context);

      // the sheet is validated by magic bytes and size, never by the declared type
      let sheet: { bytes: Uint8Array; ext: 'jpg' | 'png' } | null = null;
      if (input.sheet && input.sheet.size > 0) {
        const bytes = new Uint8Array(await input.sheet.arrayBuffer());
        if (bytes.length < MIN_BUG_SHEET_BYTES || bytes.length > MAX_BUG_SHEET_BYTES) {
          throw new ActionError({ code: 'BAD_REQUEST', message: 'That sheet could not be attached. Send the report without it.' });
        }
        const ext = isJpeg(bytes) ? 'jpg' : isPng(bytes) ? 'png' : null;
        if (!ext) {
          throw new ActionError({ code: 'BAD_REQUEST', message: 'That sheet could not be attached. Send the report without it.' });
        }
        sheet = { bytes, ext };
      }

      if (!hasBugSubstance(message, context, !!sheet)) {
        throw new ActionError({ code: 'BAD_REQUEST', message: 'Add a note about what went wrong.' });
      }

      // account context if signed in (never required)
      let userId: string | null = null;
      let account: string | undefined;
      try {
        const auth = createAuth(env);
        const session = await auth.api.getSession({ headers: ctx.request.headers });
        if (session) {
          userId = session.user.id;
          account = session.user.email;
        }
      } catch {
        /* stay anonymous on any auth error */
      }

      const id = crypto.randomUUID();
      const replyTo = input.email && input.email.includes('@') ? input.email.trim() : undefined;
      let sheetKey: string | null = null;
      if (sheet) {
        sheetKey = `bugs/${id}.${sheet.ext}`;
        await env.FONTS.put(sheetKey, sheet.bytes, {
          httpMetadata: { contentType: sheet.ext === 'png' ? 'image/png' : 'image/jpeg' },
        });
      }
      try {
        await env.DB.prepare(
          'INSERT INTO bug_reports (id, message, reply_email, user_id, context, sheet_key) VALUES (?, ?, ?, ?, ?, ?)',
        )
          .bind(id, message, replyTo ?? null, userId, JSON.stringify(context), sheetKey)
          .run();
      } catch (e) {
        // never leave an orphaned sheet behind a report that was not stored
        if (sheetKey) await env.FONTS.delete(sheetKey).catch(() => {});
        throw e;
      }

      await sendFeedbackEmail(env, {
        kind: 'bug',
        message: [
          message || '(no note)',
          '',
          '--- maker context ---',
          formatBugContext(context) || '(none)',
          sheetKey ? '\nSheet attached: open the admin page to view it.' : '',
        ].join('\n'),
        replyTo,
        page: 'maker',
        account,
      });
      return { ok: true };
    },
  }),

  // The maker funnel counter. Public (the funnel starts before any account),
  // best-effort (never blocks or breaks the maker), and
  // day-bucketed. Signed-in members also have a bounded activity counter. A generous
  // per-IP rate limit keeps junk from skewing the counts.
  trackFunnel: defineAction({
    input: z.object({
      event: z.enum(['make_view', 'sheet_drop', 'sample_try', 'grid_print', 'build_ok', 'build_fail', 'download', 'publish_ok']),
      failure: z.object({
        kind: z.enum(['mono', 'flat', 'gradient']),
        message: z.string().min(1).max(1000),
      }).optional(),
      source: z.enum(['upload', 'sample', 'unknown']).default('unknown'),
      meta: z
        .string()
        .max(40)
        .regex(/^[\w+.-]*$/)
        .optional(),
      sessionId: z.string().uuid().optional(),
      firstPage: z.string().max(120).optional(),
      referrer: z.string().max(120).optional(),
    }),
    handler: async ({ event, meta, source, failure, sessionId, firstPage, referrer }, ctx) => {
      try {
        const env = ctx.locals.runtime.env;
        const ip = ctx.request.headers.get('cf-connecting-ip') || 'anon';
        const fresh = await rateLimit(env.SESSION, `fn:${ip}`, 240, 3600);
        if (!fresh) return { ok: true };
        const nowIso = new Date().toISOString();
        const day = nowIso.slice(0, 10);
        const counter = env.DB.prepare(
          'INSERT INTO funnel (day, event, meta, count) VALUES (?,?,?,1) ON CONFLICT(day, event, meta) DO UPDATE SET count = count + 1',
        ).bind(day, event, meta || '');
        if (event === 'build_fail' && failure) {
          await env.DB.batch([counter, env.DB.prepare(
            'INSERT INTO build_failures (kind, source, message) VALUES (?, ?, ?)',
          ).bind(failure.kind, source, buildFailureMessage(failure.message))]);
        } else {
          await counter.run();
        }
        const session = await createAuth(env).api.getSession({ headers: ctx.request.headers }).catch(() => null);
        // Keep the owner's testing out of member adoption, retention, and session counts.
        const isAdminAccount = !!(session && isAdminEmail(env.ADMIN_EMAILS, session.user.email));
        if (session && !isAdminAccount && ['make_view', 'build_ok', 'build_fail', 'download'].includes(event)) {
          await env.DB.prepare(
            `INSERT INTO member_activity (user_id, day, event, source, count) VALUES (?, ?, ?, ?, 1)
             ON CONFLICT(user_id, day, event, source) DO UPDATE SET count = count + 1`,
          ).bind(session.user.id, day, event, source).run();
        }
        if (!isAdminAccount) {
          let siteHostname: string | undefined;
          try {
            siteHostname = new URL(ctx.request.url).hostname;
          } catch {
            /* ignore invalid request URL */
          }
          await recordSessionEvent({
            db: env.DB,
            event,
            sessionId,
            firstPage,
            referrer,
            siteHostname,
            signedIn: !!session,
            nowIso,
            day,
          });
        }
      } catch {
        /* a lost count must never cost a user anything */
      }
      return { ok: true };
    },
  }),

  setVisibility: defineAction({
    input: z.object({ fontId: z.string().min(1), visibility: z.enum(['public', 'private']) }),
    handler: async ({ fontId, visibility }, ctx) => {
      const { env, userId } = await requireUser(ctx);
      const owned = await env.DB.prepare('SELECT 1 FROM fonts WHERE id = ? AND owner_id = ?')
        .bind(fontId, userId)
        .first();
      if (!owned) throw new ActionError({ code: 'FORBIDDEN', message: 'Not your font.' });
      await env.DB.prepare('UPDATE fonts SET visibility = ? WHERE id = ?').bind(visibility, fontId).run();
      return { visibility };
    },
  }),

  publishFont: defineAction({
    accept: 'form',
    input: z.object({
      // Reject HTML markup characters in user-facing strings: defence in depth
      // behind the data-island escaping, so a font name can never carry a script
      // breakout no matter where it is later rendered.
      name: z
        .string()
        .min(1, 'Name your font')
        .max(60)
        .refine((s) => !/[<>&]/.test(s), 'Name cannot contain < > or &'),
      specimenWord: z
        .string()
        .max(40)
        .refine((s) => !/[<>&]/.test(s), 'Specimen cannot contain < > or &')
        .optional(),
      visibility: z.enum(['public', 'private']),
      glyphCount: z.coerce.number().int().min(0).max(10000),
      // 'normal' = monochrome (otf+ttf+woff2); 'gradient'/'flat' = COLR/CPAL color (otf+woff2, no ttf)
      treat: z.enum(['normal', 'gradient', 'flat']).default('normal'),
      otf: z.instanceof(File),
      woff2: z.instanceof(File),
      ttf: z.instanceof(File).optional(),
      // optional per-font social card (PNG), rendered client-side from the font
      ogImage: z.instanceof(File).optional(),
      // Older clients can omit sources. The first file is always the base sheet.
      sourceSheets: z.array(z.instanceof(File)).max(MAX_SOURCE_SHEETS).default([]),
      supplementSheet: z.instanceof(File).optional(),
      charset: z.string().max(2048).default(''),
      mappingConfirmed: z.boolean().default(false),
      spacingChecked: z.boolean().default(false),
      // the license the maker grants downloaders; defaults to OFL for older clients
      license: z.enum(['ofl', 'cc0', 'personal']).default('ofl'),
    }),
    handler: async (input, ctx) => {
      const env = ctx.locals.runtime.env;
      const auth = createAuth(env);
      const session = await auth.api.getSession({ headers: ctx.request.headers });
      if (!session) {
        throw new ActionError({ code: 'UNAUTHORIZED', message: 'Sign in to publish.' });
      }
      const userId = session.user.id;
      await assertNotBanned(env, userId);
      await limit(env, userId, 'publish', 20, 3600);
      const charset = input.charset.split(/\r?\n/).map(s => s.trimEnd()).filter(Boolean);
      if (!input.mappingConfirmed || !input.spacingChecked || mappingProblems(charset).length) {
        throw new ActionError({ code: 'BAD_REQUEST', message: 'Reload the maker, check the character mapping and spacing, then publish again.' });
      }
      if (containsBannedWord(input.name) || (input.specimenWord && containsBannedWord(input.specimenWord))) {
        throw new ActionError({ code: 'BAD_REQUEST', message: "That name isn't allowed." });
      }
      const handle = await ensureHandle(env.DB, userId, session.user.name, session.user.email);

      const id = await uniqueFontId(env.DB, input.name);
      const keys = { otf: `fonts/${id}.otf`, ttf: `fonts/${id}.ttf`, woff2: `fonts/${id}.woff2` };

      let sources: Awaited<ReturnType<typeof prepareSourceSheets>>;
      try {
        sources = await prepareSourceSheets(id, input.sourceSheets, input.supplementSheet);
      } catch (error) {
        throw new ActionError({ code: 'BAD_REQUEST', message: error instanceof Error ? error.message : 'Invalid source sheets.' });
      }

      const otf = new Uint8Array(await input.otf.arrayBuffer());
      const woff2 = new Uint8Array(await input.woff2.arrayBuffer());
      const ttf = input.ttf ? new Uint8Array(await input.ttf.arrayBuffer()) : null;
      // optional share card: accept only a real PNG within the image size cap
      const ogBytes =
        input.ogImage && input.ogImage.size > 0 ? new Uint8Array(await input.ogImage.arrayBuffer()) : null;
      const hasOg = !!ogBytes && ogBytes.length <= MAX_AVATAR_BYTES && isPng(ogBytes);

      // size floor (must have built) + ceiling (no unbounded R2 writes)
      if (otf.length < 256 || woff2.length < 256 || (ttf && ttf.length < 256)) {
        throw new ActionError({ code: 'BAD_REQUEST', message: 'That font did not build correctly.' });
      }
      if (otf.length > MAX_FONT_BYTES || woff2.length > MAX_FONT_BYTES || (ttf && ttf.length > MAX_FONT_BYTES)) {
        throw new ActionError({ code: 'BAD_REQUEST', message: 'Font file too large.' });
      }
      // validate real font signatures (don't trust the client-declared type)
      if (!isOtf(otf) || !isWoff2(woff2) || (ttf && !isTtf(ttf))) {
        throw new ActionError({ code: 'BAD_REQUEST', message: 'Those are not valid font files.' });
      }
      // table-checksum gate: never publish a font Windows would reject
      const otfCk = verifySfntChecksums(otf);
      if (!otfCk.ok) {
        throw new ActionError({ code: 'BAD_REQUEST', message: `Font has invalid checksums: ${otfCk.errors.join('; ')}` });
      }
      if (ttf) {
        const ttfCk = verifySfntChecksums(ttf);
        if (!ttfCk.ok) {
          throw new ActionError({ code: 'BAD_REQUEST', message: `TTF has invalid checksums: ${ttfCk.errors.join('; ')}` });
        }
      }

      // A real color font carries its own COLR/CPAL color, so no CSS treatment
      // is applied (treat stays 'normal'); it just earns the color badge.
      const isColor = input.treat !== 'normal';
      const meta = {
        treat: 'normal',
        size: 96,
        italic: false,
        badge: isColor ? 'color' : null,
        family: input.name,
        designer: handle,
        ofl: '',
        standIn: false,
        builtWith: 'fonthead maker',
        license: input.license,
        og: hasOg,
        sourceSheets: sources.sheets,
        charset,
        reviewed: { mapping: true, spacing: true },
        ...(isColor ? { colorMode: input.treat } : {}),
      };
      const word = (input.specimenWord || '').trim() || input.name;

      // Write R2 then D1 with rollback: if the row insert fails after any object
      // was written, delete those objects so a failed publish never orphans
      // binaries in the bucket.
      const objects: PublicationObject[] = [
        { key: keys.otf, bytes: otf, contentType: 'font/otf' },
        { key: keys.woff2, bytes: woff2, contentType: 'font/woff2' },
        ...sources.objects,
      ];
      if (ttf) objects.push({ key: keys.ttf, bytes: ttf, contentType: 'font/ttf' });
      if (hasOg && ogBytes) objects.push({ key: `og/${id}.png`, bytes: ogBytes, contentType: 'image/png' });
      try {
        await storeFontPublication(env.FONTS, objects, () => env.DB.prepare(
          `INSERT INTO fonts
             (id, owner_id, name, maker_handle, specimen_word, meta, visibility,
              glyph_count, otf_key, ttf_key, woff2_key, otf_size, ttf_size, woff2_size, votes_count)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
        )
          .bind(
            id,
            userId,
            input.name,
            handle,
            word,
            JSON.stringify(meta),
            input.visibility,
            input.glyphCount,
            keys.otf,
            ttf ? keys.ttf : null,
            keys.woff2,
            otf.length,
            ttf ? ttf.length : null,
            woff2.length,
          )
          .run());
      } catch (e) {
        if (e instanceof ActionError) throw e;
        throw new ActionError({ code: 'INTERNAL_SERVER_ERROR', message: 'Publish failed, nothing was saved. Try again.' });
      }

      return { id, handle, visibility: input.visibility };
    },
  }),

  // Anyone signed in can flag a font they can see. The report is stored for an
  // admin to action; it does not change the font's visibility.
  reportFont: defineAction({
    input: z.object({ fontId: z.string().min(1), reason: z.string().min(1, 'Add a reason').max(500) }),
    handler: async ({ fontId, reason }, ctx) => {
      const { env, userId } = await requireUser(ctx);
      await limit(env, userId, 'report', 15, 3600);
      await assertInteractable(env, fontId, userId);
      await env.DB.prepare("INSERT INTO reports (id, target_type, font_id, reporter_id, reason) VALUES (?,'font',?,?,?)")
        .bind(crypto.randomUUID(), fontId, userId, reason.trim())
        .run();
      return { ok: true };
    },
  }),

  // Report a maker (a griefed handle or profile). Lands in the same admin queue
  // as font reports, tagged target_type='maker'. Resolves the public handle to a
  // user id server-side; you cannot report yourself.
  reportMaker: defineAction({
    input: z.object({ handle: z.string().min(1).max(40), reason: z.string().min(1, 'Add a reason').max(500) }),
    handler: async ({ handle, reason }, ctx) => {
      const { env, userId } = await requireUser(ctx);
      await limit(env, userId, 'report', 15, 3600);
      const target = await env.DB.prepare('SELECT id FROM "user" WHERE handle = ?')
        .bind(normalizeHandle(handle))
        .first<{ id: string }>();
      if (!target) throw new ActionError({ code: 'NOT_FOUND', message: 'No such maker.' });
      if (target.id === userId) throw new ActionError({ code: 'BAD_REQUEST', message: 'You cannot report yourself.' });
      await env.DB.prepare("INSERT INTO reports (id, target_type, reported_user_id, reporter_id, reason) VALUES (?,'maker',?,?,?)")
        .bind(crypto.randomUUID(), target.id, userId, reason.trim())
        .run();
      return { ok: true };
    },
  }),

  // Admin takedown: delete the row (cascades votes/favorites/reports) and remove
  // the font's R2 objects so nothing is left serving.
  removeFont: defineAction({
    input: z.object({ fontId: z.string().min(1) }),
    handler: async ({ fontId }, ctx) => {
      const { env, email } = await requireUser(ctx);
      if (!isAdmin(env, email)) throw new ActionError({ code: 'FORBIDDEN', message: 'Not allowed.' });
      const row = await env.DB.prepare('SELECT otf_key, ttf_key, woff2_key, meta FROM fonts WHERE id = ?')
        .bind(fontId)
        .first<{ otf_key: string | null; ttf_key: string | null; woff2_key: string | null; meta: string }>();
      if (!row) throw new ActionError({ code: 'NOT_FOUND', message: 'No such font.' });
      await env.DB.prepare('DELETE FROM fonts WHERE id = ?').bind(fontId).run();
      const keys = [row.otf_key, row.ttf_key, row.woff2_key].filter((k): k is string => !!k);
      keys.push(`og/${fontId}.png`, ...sourceSheetKeys(fontId, row.meta));
      await Promise.allSettled(keys.map((k) => env.FONTS.delete(k)));
      return { ok: true };
    },
  }),

  // An author deleting their OWN font. Same teardown as the admin takedown but
  // gated to the owner: the row, its votes/favorites/reports, and every R2 object
  // (the otf/ttf/woff2 binaries and the social card). Irreversible.
  deleteOwnFont: defineAction({
    input: z.object({ fontId: z.string().min(1) }),
    handler: async ({ fontId }, ctx) => {
      const { env, userId } = await requireUser(ctx);
      const row = await env.DB.prepare(
        'SELECT owner_id, otf_key, ttf_key, woff2_key, meta FROM fonts WHERE id = ?',
      )
        .bind(fontId)
        .first<{ owner_id: string | null; otf_key: string | null; ttf_key: string | null; woff2_key: string | null; meta: string }>();
      if (!row) throw new ActionError({ code: 'NOT_FOUND', message: 'No such font.' });
      if (row.owner_id !== userId) throw new ActionError({ code: 'FORBIDDEN', message: 'That is not your font.' });
      await limit(env, userId, 'delfont', 30, 3600);
      await env.DB.prepare('DELETE FROM votes WHERE font_id = ?').bind(fontId).run();
      await env.DB.prepare('DELETE FROM favorites WHERE font_id = ?').bind(fontId).run();
      await env.DB.prepare('DELETE FROM reports WHERE font_id = ?').bind(fontId).run();
      await env.DB.prepare('DELETE FROM fonts WHERE id = ?').bind(fontId).run();
      const keys = [row.otf_key, row.ttf_key, row.woff2_key].filter((k): k is string => !!k);
      keys.push(`og/${fontId}.png`); // the social card, if any (no-op delete otherwise)
      keys.push(...sourceSheetKeys(fontId, row.meta));
      await Promise.allSettled(keys.map((k) => env.FONTS.delete(k)));
      return { ok: true };
    },
  }),

  // An author editing their OWN published font's details: the display name, the
  // specimen word, and the license. The binaries are untouched (the files keep
  // the internal name they were built with). The og share card renders only the
  // specimen word, so it is dropped (falling back to the generic og image) only
  // when that word changes.
  updateOwnFont: defineAction({
    input: z.object({
      fontId: z.string().min(1),
      // same markup-character defence as publishFont
      name: z
        .string()
        .min(1, 'Name your font')
        .max(60)
        .refine((s) => !/[<>&]/.test(s), 'Name cannot contain < > or &'),
      specimenWord: z
        .string()
        .max(40)
        .refine((s) => !/[<>&]/.test(s), 'Specimen cannot contain < > or &')
        .optional(),
      license: z.enum(['ofl', 'cc0', 'personal']),
    }),
    handler: async (input, ctx) => {
      const { env, userId } = await requireUser(ctx);
      const row = await env.DB.prepare('SELECT owner_id, specimen_word, meta FROM fonts WHERE id = ?')
        .bind(input.fontId)
        .first<{ owner_id: string | null; specimen_word: string; meta: string }>();
      if (!row) throw new ActionError({ code: 'NOT_FOUND', message: 'No such font.' });
      if (row.owner_id !== userId) throw new ActionError({ code: 'FORBIDDEN', message: 'That is not your font.' });
      await limit(env, userId, 'editfont', 30, 3600);
      if (containsBannedWord(input.name) || (input.specimenWord && containsBannedWord(input.specimenWord))) {
        throw new ActionError({ code: 'BAD_REQUEST', message: "That name isn't allowed." });
      }
      // resolve the word the same way publish does: empty falls back to the name
      const word = (input.specimenWord || '').trim() || input.name;
      const { meta, dropOg } = editedFontMeta(row.meta, {
        name: input.name,
        license: input.license,
        specimenChanged: word !== row.specimen_word,
      });
      await env.DB.prepare('UPDATE fonts SET name = ?, specimen_word = ?, meta = ? WHERE id = ? AND owner_id = ?')
        .bind(input.name, word, meta, input.fontId, userId)
        .run();
      // D1 first, R2 second: meta.og is already false, so the page falls back to
      // the generic og image even if this delete fails (the orphan is purged by
      // deleteOwnFont/deleteAccount later, which always push the og key).
      if (dropOg) {
        try {
          await env.FONTS.delete(`og/${input.fontId}.png`);
        } catch {
          /* best-effort */
        }
      }
      return { ok: true, name: input.name, specimenWord: word, license: input.license };
    },
  }),

  // Admin: soft-ban a user (read-only). Refuses to ban yourself or another admin
  // so you can never lock the team out.
  banUser: defineAction({
    input: z.object({ userId: z.string().min(1), reason: z.string().max(500).optional() }),
    handler: async ({ userId: targetId, reason }, ctx) => {
      const { env, userId, email } = await requireUser(ctx);
      if (!isAdmin(env, email)) throw new ActionError({ code: 'FORBIDDEN', message: 'Not allowed.' });
      if (targetId === userId) throw new ActionError({ code: 'BAD_REQUEST', message: 'You cannot ban yourself.' });
      const target = await env.DB.prepare('SELECT email FROM "user" WHERE id = ?')
        .bind(targetId)
        .first<{ email: string }>();
      if (!target) throw new ActionError({ code: 'NOT_FOUND', message: 'No such user.' });
      if (isAdmin(env, target.email)) throw new ActionError({ code: 'FORBIDDEN', message: 'Cannot ban an admin.' });
      await env.DB.prepare('UPDATE "user" SET banned = 1, banned_at = ?, ban_reason = ? WHERE id = ?')
        .bind(new Date().toISOString(), (reason || '').trim() || null, targetId)
        .run();
      return { ok: true };
    },
  }),

  // Admin: lift a ban.
  unbanUser: defineAction({
    input: z.object({ userId: z.string().min(1) }),
    handler: async ({ userId: targetId }, ctx) => {
      const { env, email } = await requireUser(ctx);
      if (!isAdmin(env, email)) throw new ActionError({ code: 'FORBIDDEN', message: 'Not allowed.' });
      await env.DB.prepare('UPDATE "user" SET banned = 0, banned_at = NULL, ban_reason = NULL WHERE id = ?')
        .bind(targetId)
        .run();
      return { ok: true };
    },
  }),

  // Admin: mark a report handled so it leaves the queue (reviewed, or actioned).
  resolveReport: defineAction({
    input: z.object({ reportId: z.string().min(1) }),
    handler: async ({ reportId }, ctx) => {
      const { env, email } = await requireUser(ctx);
      if (!isAdmin(env, email)) throw new ActionError({ code: 'FORBIDDEN', message: 'Not allowed.' });
      await env.DB.prepare("UPDATE reports SET status = 'resolved' WHERE id = ?").bind(reportId).run();
      return { ok: true };
    },
  }),

  // Admin: close a bug report. The attached sheet is someone's handwriting, sent
  // only so a bug could be fixed, so closing the report deletes it from R2.
  resolveBugReport: defineAction({
    input: z.object({ reportId: z.string().min(1) }),
    handler: async ({ reportId }, ctx) => {
      const { env, email } = await requireUser(ctx);
      if (!isAdmin(env, email)) throw new ActionError({ code: 'FORBIDDEN', message: 'Not allowed.' });
      const row = await env.DB.prepare('SELECT sheet_key FROM bug_reports WHERE id = ?')
        .bind(reportId)
        .first<{ sheet_key: string | null }>();
      if (!row) throw new ActionError({ code: 'NOT_FOUND', message: 'No such report.' });
      if (row.sheet_key) await env.FONTS.delete(row.sheet_key);
      await env.DB.prepare("UPDATE bug_reports SET status = 'resolved', sheet_key = NULL WHERE id = ?")
        .bind(reportId)
        .run();
      return { ok: true };
    },
  }),

  // Live availability for the handle picker. Read-only: returns the normalized
  // form and whether it is free, taken, or not a valid handle.
  checkHandle: defineAction({
    input: z.object({ handle: z.string().min(1).max(40) }),
    handler: async ({ handle }, ctx) => {
      // Anonymous-friendly: the sign-up picker calls this before an account
      // exists. Availability is public anyway (handles live at /u/<handle>). When
      // signed in (the account editor) the user's own handle is excluded.
      const env = ctx.locals.runtime.env;
      const auth = createAuth(env);
      const session = await auth.api.getSession({ headers: ctx.request.headers });
      const who = session?.user.id ?? ctx.request.headers.get('cf-connecting-ip') ?? 'anon';
      await limit(env, who, 'handlecheck', 60, 60);
      const normalized = normalizeHandle(handle);
      if (!isValidHandle(handle) || RESERVED_HANDLES.has(normalized)) {
        return { available: false, normalized, reason: 'invalid' as const };
      }
      const taken = session
        ? await env.DB.prepare('SELECT 1 FROM "user" WHERE handle = ? AND id <> ?')
            .bind(normalized, session.user.id)
            .first()
        : await env.DB.prepare('SELECT 1 FROM "user" WHERE handle = ?').bind(normalized).first();
      return { available: !taken, normalized, reason: (taken ? 'taken' : 'ok') as 'taken' | 'ok' };
    },
  }),

  // Claim a handle, once. Sets it and locks it, and rewrites the maker credit on
  // the owner's existing fonts so their attribution stays correct. The user
  // UPDATE is guarded by handle_locked = 0 so a second claim cannot overwrite it,
  // and a UNIQUE(handle) collision (someone claimed it between check and claim)
  // surfaces as a conflict.
  claimHandle: defineAction({
    input: z.object({ handle: z.string().min(1).max(40) }),
    handler: async ({ handle }, ctx) => {
      const { env, userId } = await requireUser(ctx);
      await limit(env, userId, 'claimhandle', 10, 3600);
      const normalized = normalizeHandle(handle);
      if (!isValidHandle(handle) || RESERVED_HANDLES.has(normalized)) {
        throw new ActionError({
          code: 'BAD_REQUEST',
          message: 'Pick a handle of 2 to 32 letters, numbers, dots, or dashes.',
        });
      }
      if (containsBannedWord(normalized)) {
        throw new ActionError({ code: 'BAD_REQUEST', message: "That handle isn't allowed." });
      }
      const current = await env.DB.prepare('SELECT handle_locked FROM "user" WHERE id = ?')
        .bind(userId)
        .first<{ handle_locked: number }>();
      if (current?.handle_locked) {
        throw new ActionError({ code: 'FORBIDDEN', message: 'Your handle is already set.' });
      }
      try {
        const now = new Date().toISOString();
        const setUser = env.DB
          .prepare('UPDATE "user" SET handle = ?, handle_locked = 1, "updatedAt" = ? WHERE id = ? AND handle_locked = 0')
          .bind(normalized, now, userId);
        const setFonts = env.DB.prepare('UPDATE fonts SET maker_handle = ? WHERE owner_id = ?').bind(normalized, userId);
        const results = await env.DB.batch([setUser, setFonts]);
        const changed = results[0]?.meta?.changes ?? 0;
        if (!changed) {
          throw new ActionError({ code: 'CONFLICT', message: 'Your handle is already set.' });
        }
      } catch (e) {
        if (e instanceof ActionError) throw e;
        throw new ActionError({ code: 'CONFLICT', message: 'That handle was just taken. Pick another.' });
      }
      return { handle: normalized };
    },
  }),

  // Edit the profile: display name, bio, and an optional avatar. The avatar is
  // validated by magic bytes (no SVG) and size, stripped of EXIF/XMP/text
  // metadata (ADR 0085), written to R2 under avatars/<id>, then recorded on the
  // user row. A failed row update drops the just-written
  // object, and a format change cleans up the previous key so nothing orphans.
  updateProfile: defineAction({
    accept: 'form',
    input: z.object({
      name: z
        .string()
        .min(1, 'Add a name')
        .max(60)
        .refine((s) => !/[<>&]/.test(s), 'Name cannot contain < > or &'),
      bio: z
        .string()
        .max(280)
        .refine((s) => !/[<>&]/.test(s), 'Bio cannot contain < > or &')
        .optional(),
      avatar: z.instanceof(File).optional(),
    }),
    handler: async (input, ctx) => {
      const { env, userId } = await requireUser(ctx);
      await limit(env, userId, 'profile', 30, 3600);
      const bio = (input.bio || '').trim();

      let newKey: string | null = null;
      if (input.avatar && input.avatar.size > 0) {
        const bytes = new Uint8Array(await input.avatar.arrayBuffer());
        if (bytes.length < MIN_AVATAR_BYTES) {
          throw new ActionError({ code: 'BAD_REQUEST', message: 'That image did not upload correctly.' });
        }
        if (bytes.length > MAX_AVATAR_BYTES) {
          throw new ActionError({ code: 'BAD_REQUEST', message: 'Avatar must be under 2 MB.' });
        }
        const ext = imageExt(bytes);
        if (!ext) {
          throw new ActionError({ code: 'BAD_REQUEST', message: 'Avatar must be a PNG, JPEG, or WebP image.' });
        }
        // Avatars are public, so never store the bytes as uploaded: a phone photo's
        // EXIF can carry GPS coordinates. A file the stripper cannot walk is rejected.
        let clean: Uint8Array;
        try {
          clean = stripImageMetadata(bytes, ext).bytes;
        } catch (e) {
          if (!(e instanceof ImageMetadataError)) throw e;
          throw new ActionError({
            code: 'BAD_REQUEST',
            message: 'That image could not be read. Try saving it again as a PNG or JPEG.',
          });
        }
        newKey = `avatars/${userId}.${ext}`;
        await env.FONTS.put(newKey, clean, { httpMetadata: { contentType: AVATAR_CONTENT_TYPE[ext] } });
      }

      const prev = await env.DB.prepare('SELECT image FROM "user" WHERE id = ?')
        .bind(userId)
        .first<{ image: string | null }>();
      const prevKey = prev?.image ?? null;

      try {
        const now = new Date().toISOString();
        if (newKey) {
          await env.DB.prepare('UPDATE "user" SET name = ?, bio = ?, image = ?, "updatedAt" = ? WHERE id = ?')
            .bind(input.name, bio, newKey, now, userId)
            .run();
        } else {
          await env.DB.prepare('UPDATE "user" SET name = ?, bio = ?, "updatedAt" = ? WHERE id = ?')
            .bind(input.name, bio, now, userId)
            .run();
        }
      } catch {
        if (newKey) await env.FONTS.delete(newKey).catch(() => {});
        throw new ActionError({ code: 'INTERNAL_SERVER_ERROR', message: 'Could not save your profile. Try again.' });
      }

      if (newKey && prevKey && prevKey !== newKey) {
        await env.FONTS.delete(prevKey).catch(() => {});
      }
      return { ok: true, image: newKey ?? prevKey };
    },
  }),

  // Self-service account deletion: removes the account and everything tied to it,
  // the published fonts plus their R2 binaries and social cards, the avatar, and
  // every vote, favorite, and report. Deletes are explicit and ordered rather
  // than leaning on FK cascade, and other makers' fonts are recounted so the wall
  // ranking does not drift after the account's votes are removed. Irreversible.
  deleteAccount: defineAction({
    input: z.object({ confirm: z.string() }),
    handler: async ({ confirm }, ctx) => {
      const { env, userId } = await requireUser(ctx);
      if (confirm.trim().toLowerCase() !== 'delete') {
        throw new ActionError({ code: 'BAD_REQUEST', message: 'Type DELETE to confirm.' });
      }
      await limit(env, userId, 'delete-account', 5, 3600);

      // chunk IN-lists to stay under D1's bound-parameter limit
      const chunk = <T>(arr: T[], n: number): T[][] => {
        const out: T[][] = [];
        for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
        return out;
      };

      // the user's fonts: rows to drop, plus R2 keys (binaries + social card) to purge
      const { results: myFonts } = await env.DB.prepare(
        'SELECT id, otf_key, ttf_key, woff2_key, meta FROM fonts WHERE owner_id = ?',
      )
        .bind(userId)
        .all<{ id: string; otf_key: string | null; ttf_key: string | null; woff2_key: string | null; meta: string }>();
      const fontIds = (myFonts ?? []).map((f) => f.id);
      const r2keys: string[] = [];
      for (const f of myFonts ?? []) {
        for (const k of [f.otf_key, f.ttf_key, f.woff2_key]) if (k) r2keys.push(k);
        r2keys.push(`og/${f.id}.png`);
        r2keys.push(...sourceSheetKeys(f.id, f.meta));
      }
      const urow = await env.DB.prepare('SELECT image FROM "user" WHERE id = ?')
        .bind(userId)
        .first<{ image: string | null }>();
      if (urow?.image) r2keys.push(urow.image);
      // sheets the user attached to bug reports (ADR 0060)
      const { results: myBugs } = await env.DB.prepare(
        'SELECT sheet_key FROM bug_reports WHERE user_id = ? AND sheet_key IS NOT NULL',
      )
        .bind(userId)
        .all<{ sheet_key: string }>();
      for (const b of myBugs ?? []) r2keys.push(b.sheet_key);

      // purge R2 first, best-effort: a stray object is harmless, a kept account is not
      await Promise.allSettled(r2keys.map((k) => env.FONTS.delete(k)));

      // drop the user's fonts and everything that hangs off them
      for (const ids of chunk(fontIds, 50)) {
        const ph = ids.map(() => '?').join(',');
        await env.DB.prepare(`DELETE FROM votes WHERE font_id IN (${ph})`).bind(...ids).run();
        await env.DB.prepare(`DELETE FROM favorites WHERE font_id IN (${ph})`).bind(...ids).run();
        await env.DB.prepare(`DELETE FROM reports WHERE font_id IN (${ph})`).bind(...ids).run();
        await env.DB.prepare(`DELETE FROM fonts WHERE id IN (${ph})`).bind(...ids).run();
      }

      // the user's votes on other makers' fonts: remove, then recount those fonts
      const { results: voted } = await env.DB.prepare('SELECT font_id FROM votes WHERE user_id = ?')
        .bind(userId)
        .all<{ font_id: string }>();
      await env.DB.prepare('DELETE FROM votes WHERE user_id = ?').bind(userId).run();
      for (const ids of chunk((voted ?? []).map((v) => v.font_id), 50)) {
        const ph = ids.map(() => '?').join(',');
        await env.DB
          .prepare(`UPDATE fonts SET votes_count = (SELECT COUNT(*) FROM votes WHERE font_id = fonts.id) WHERE id IN (${ph})`)
          .bind(...ids)
          .run();
      }

      // the user's favorites, reports against them, and anonymize reports they filed
      await env.DB.prepare('DELETE FROM favorites WHERE user_id = ?').bind(userId).run();
      await env.DB.prepare('DELETE FROM reports WHERE reported_user_id = ?').bind(userId).run();
      await env.DB.prepare('UPDATE reports SET reporter_id = NULL WHERE reporter_id = ?').bind(userId).run();
      await env.DB.prepare('DELETE FROM bug_reports WHERE user_id = ?').bind(userId).run();
      await env.DB.prepare('DELETE FROM maker_reviews WHERE user_id = ?').bind(userId).run();
      await env.DB.prepare('DELETE FROM member_activity WHERE user_id = ?').bind(userId).run();

      // auth records last, then the account itself
      await env.DB.prepare('DELETE FROM session WHERE "userId" = ?').bind(userId).run();
      await env.DB.prepare('DELETE FROM account WHERE "userId" = ?').bind(userId).run();
      await env.DB.prepare('DELETE FROM "user" WHERE id = ?').bind(userId).run();

      return { ok: true };
    },
  }),
};
