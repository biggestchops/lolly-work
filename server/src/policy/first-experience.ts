// SPDX-License-Identifier: MPL-2.0
/**
 * First-use experience policy - what a new visitor meets before setting their
 * own favourites or preferences:
 *
 *   - `theme`: let each person choose (`user`), start new visitors on a chosen
 *     theme (`default`), or lock one theme for everyone (`locked`).
 *   - `defaultView`: let each person choose (`user`), start new visitors on a
 *     chosen browse shelf (`default`), or always open root visits there (`locked`).
 *   - `featuredTools`: pack defaults (`pack`), an admin-ordered list (`custom`),
 *     or none until the person stars a tool (`none`).
 *   - `featuredUtilities`: standard utilities (`default`), an admin-ordered list
 *     of utility views and utility tools (`custom`), or none (`none`).
 *   - `welcome`: standard Lolly welcome (`default`), an organisation welcome
 *     notice (`custom`), or no welcome notice (`none`).
 *   - `firstPiece`: standard first-minute starter tile (`default`), turned off
 *     (`off`), or a chosen tool and optional template (`custom`).
 *
 * All strings are plain text (never markup) and links are restricted to safe
 * relative, hash or HTTP(S) destinations.
 */

export type FirstExperienceThemeValue = 'light' | 'dark' | 'brand';
export type FirstExperienceThemeMode = 'user' | 'default' | 'locked';

export type FirstExperienceViewValue = 'tools' | 'utilities' | 'assets' | 'projects';
export type FirstExperienceViewMode = 'user' | 'default' | 'locked';

export type FeaturedToolsMode = 'pack' | 'custom' | 'none';
export type FeaturedUtilitiesMode = 'default' | 'custom' | 'none';
export type WelcomeNoticeMode = 'default' | 'custom' | 'none';
export type FirstPieceMode = 'default' | 'off' | 'custom';

export interface FirstExperienceThemePolicy {
  mode: FirstExperienceThemeMode;
  value?: FirstExperienceThemeValue;
}

export interface FirstExperienceViewPolicy {
  mode: FirstExperienceViewMode;
  value?: FirstExperienceViewValue;
}

export interface FeaturedItemsPolicy<M extends string> {
  mode: M;
  items?: string[];
}

export interface WelcomeNoticePolicy {
  mode: WelcomeNoticeMode;
  title?: string;
  body?: string;
  ctaLabel?: string;
  ctaHref?: string;
}

export interface FirstPiecePolicy {
  mode: FirstPieceMode;
  toolId?: string;
  templateId?: string;
}

export interface FirstExperiencePolicy {
  theme: FirstExperienceThemePolicy;
  defaultView: FirstExperienceViewPolicy;
  featuredTools: FeaturedItemsPolicy<FeaturedToolsMode>;
  featuredUtilities: FeaturedItemsPolicy<FeaturedUtilitiesMode>;
  welcome: WelcomeNoticePolicy;
  firstPiece: FirstPiecePolicy;
  updatedAt?: string;
  updatedBy?: string;
}

/** Compact policy-as-code representation: only non-default sections appear. */
export interface FirstExperienceExport {
  theme?: FirstExperienceThemePolicy;
  defaultView?: FirstExperienceViewPolicy;
  featuredTools?: FeaturedItemsPolicy<FeaturedToolsMode>;
  featuredUtilities?: FeaturedItemsPolicy<FeaturedUtilitiesMode>;
  welcome?: WelcomeNoticePolicy;
  firstPiece?: FirstPiecePolicy;
}

/** Projected wire shape inside GET /api/v1/org-config. */
export type OrgFirstExperience = FirstExperienceExport;

export const FIRST_EXPERIENCE_MAX_ITEMS = 12;
export const WELCOME_TITLE_MAX = 140;
export const WELCOME_BODY_MAX = 600;
export const WELCOME_CTA_LABEL_MAX = 60;
export const WELCOME_CTA_HREF_MAX = 512;

const THEME_VALUES = new Set<string>(['light', 'dark', 'brand']);
const THEME_MODES = new Set<string>(['user', 'default', 'locked']);
const VIEW_VALUES = new Set<string>(['tools', 'utilities', 'assets', 'projects']);
const VIEW_MODES = new Set<string>(['user', 'default', 'locked']);
const TOOL_MODES = new Set<string>(['pack', 'custom', 'none']);
const UTILITY_MODES = new Set<string>(['default', 'custom', 'none']);
const WELCOME_MODES = new Set<string>(['default', 'custom', 'none']);
const FIRST_PIECE_MODES = new Set<string>(['default', 'off', 'custom']);

const TOOL_SLUG = /^[a-z0-9][a-z0-9-]*$/;
const FIRST_PIECE_TOOL_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FIRST_PIECE_TEMPLATE_SLUG = /^[a-z0-9][a-z0-9-_]{0,63}$/;

/** Built-in utility views in the Lolly web shell (`view:<id>`). */
export const BUILTIN_UTILITY_VIEWS: ReadonlyArray<{ id: string; name: string; description: string }> = [
  { id: 'view:verify', name: 'Verify & Inspect', description: 'Check file provenance, Content Credentials and metadata on-device.' },
  { id: 'view:pdf-extract', name: 'Unpack', description: 'Extract marks, colours, fonts, images and text from PDFs and design files.' },
  { id: 'view:compare', name: 'Compare', description: 'Compare text, tables, documents, images and PDFs locally.' },
  { id: 'view:prepare', name: 'Prepare for sharing', description: 'Review and redact private details before sharing.' },
  { id: 'view:extract', name: 'Read and extract', description: 'Pull text, tables and images page by page as Markdown or JSON.' },
  { id: 'view:rebrand', name: 'Rebrand', description: 'Move an existing presentation onto the active design system.' },
  { id: 'view:color-lab', name: 'Colour Lab', description: 'Inspect palettes, contrast and colour conversions.' },
  { id: 'view:music', name: 'Music generator', description: 'Compose procedural tracks with Content Credentials.' },
  { id: 'view:data', name: 'Spreadsheet', description: 'Inspect and clean tabular data locally.' },
  { id: 'view:script', name: 'Script', description: 'Write and time narration scripts.' },
];

const KNOWN_UTILITY_VIEW_IDS = new Set<string>(BUILTIN_UTILITY_VIEWS.map((v) => v.id));

export const DEFAULT_FIRST_EXPERIENCE: FirstExperiencePolicy = {
  theme: { mode: 'user' },
  defaultView: { mode: 'user' },
  featuredTools: { mode: 'pack' },
  featuredUtilities: { mode: 'default' },
  welcome: { mode: 'default' },
  firstPiece: { mode: 'default' },
};

const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hasControlOrMarkup = (s: string): boolean => /[<>]|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s);
const safeHref = (s: string): boolean => {
  if (!s || s.length > WELCOME_CTA_HREF_MAX || /[\s\\<>]/.test(s) || /[\u0000-\u001f\u007f]/.test(s)) return false;
  if (s.startsWith('/')) return !s.startsWith('//');
  if (s.startsWith('#')) return true;
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
  } catch {
    return false;
  }
};

export type NormalizeFirstExperienceResult =
  | { ok: true; policy: FirstExperiencePolicy }
  | { ok: false; field: string; reason: string };

/** Validate and canonicalize an incoming FirstExperiencePolicy or partial export. */
export function normalizeFirstExperience(
  raw: unknown,
  meta?: { updatedAt?: string; updatedBy?: string },
): NormalizeFirstExperienceResult {
  if (!isRec(raw)) return { ok: false, field: 'policy', reason: 'Expected a JSON object.' };
  const allowedTop = new Set(['theme', 'defaultView', 'featuredTools', 'featuredUtilities', 'welcome', 'firstPiece', 'updatedAt', 'updatedBy']);
  for (const k of Object.keys(raw)) {
    if (!allowedTop.has(k)) return { ok: false, field: k, reason: `Unknown field "${k}".` };
  }

  // 1. theme
  let theme: FirstExperienceThemePolicy = { mode: 'user' };
  if (raw.theme !== undefined) {
    if (!isRec(raw.theme) || typeof raw.theme.mode !== 'string' || !THEME_MODES.has(raw.theme.mode)) {
      return { ok: false, field: 'theme', reason: 'theme.mode must be "user", "default" or "locked".' };
    }
    const mode = raw.theme.mode as FirstExperienceThemeMode;
    if (mode === 'user') {
      theme = { mode: 'user' };
    } else {
      if (typeof raw.theme.value !== 'string' || !THEME_VALUES.has(raw.theme.value)) {
        return { ok: false, field: 'theme.value', reason: 'Choose "light", "dark" or "brand" when setting or locking the theme.' };
      }
      theme = { mode, value: raw.theme.value as FirstExperienceThemeValue };
    }
  }

  // 2. defaultView
  let defaultView: FirstExperienceViewPolicy = { mode: 'user' };
  if (raw.defaultView !== undefined) {
    if (!isRec(raw.defaultView) || typeof raw.defaultView.mode !== 'string' || !VIEW_MODES.has(raw.defaultView.mode)) {
      return { ok: false, field: 'defaultView', reason: 'defaultView.mode must be "user", "default" or "locked".' };
    }
    const mode = raw.defaultView.mode as FirstExperienceViewMode;
    if (mode === 'user') {
      defaultView = { mode: 'user' };
    } else {
      if (typeof raw.defaultView.value !== 'string' || !VIEW_VALUES.has(raw.defaultView.value)) {
        return { ok: false, field: 'defaultView.value', reason: 'Choose "tools", "utilities", "assets" or "projects" for the starting view.' };
      }
      defaultView = { mode, value: raw.defaultView.value as FirstExperienceViewValue };
    }
  }

  // 3. featuredTools
  let featuredTools: FeaturedItemsPolicy<FeaturedToolsMode> = { mode: 'pack' };
  if (raw.featuredTools !== undefined) {
    if (!isRec(raw.featuredTools) || typeof raw.featuredTools.mode !== 'string' || !TOOL_MODES.has(raw.featuredTools.mode)) {
      return { ok: false, field: 'featuredTools', reason: 'featuredTools.mode must be "pack", "custom" or "none".' };
    }
    const mode = raw.featuredTools.mode as FeaturedToolsMode;
    if (mode === 'custom') {
      if (!Array.isArray(raw.featuredTools.items)) {
        return { ok: false, field: 'featuredTools.items', reason: 'Provide an ordered array of tool IDs for custom featured tools.' };
      }
      const dedup: string[] = [];
      for (const entry of raw.featuredTools.items) {
        if (typeof entry !== 'string') return { ok: false, field: 'featuredTools.items', reason: 'Each featured tool ID must be a string.' };
        const slug = entry.trim();
        if (!slug || slug.length > 80 || !TOOL_SLUG.test(slug)) {
          return { ok: false, field: 'featuredTools.items', reason: `Invalid tool ID "${entry}". Use lowercase tool slugs.` };
        }
        if (!dedup.includes(slug)) dedup.push(slug);
      }
      if (!dedup.length) {
        return { ok: false, field: 'featuredTools.items', reason: 'Pick at least one tool, or choose "none" to hide the featured row.' };
      }
      if (dedup.length > FIRST_EXPERIENCE_MAX_ITEMS) {
        return { ok: false, field: 'featuredTools.items', reason: `Featured tools may list at most ${FIRST_EXPERIENCE_MAX_ITEMS} items.` };
      }
      featuredTools = { mode: 'custom', items: dedup };
    } else {
      featuredTools = { mode };
    }
  }

  // 4. featuredUtilities
  let featuredUtilities: FeaturedItemsPolicy<FeaturedUtilitiesMode> = { mode: 'default' };
  if (raw.featuredUtilities !== undefined) {
    if (!isRec(raw.featuredUtilities) || typeof raw.featuredUtilities.mode !== 'string' || !UTILITY_MODES.has(raw.featuredUtilities.mode)) {
      return { ok: false, field: 'featuredUtilities', reason: 'featuredUtilities.mode must be "default", "custom" or "none".' };
    }
    const mode = raw.featuredUtilities.mode as FeaturedUtilitiesMode;
    if (mode === 'custom') {
      if (!Array.isArray(raw.featuredUtilities.items)) {
        return { ok: false, field: 'featuredUtilities.items', reason: 'Provide an ordered array of utility IDs for custom featured utilities.' };
      }
      const dedup: string[] = [];
      for (const entry of raw.featuredUtilities.items) {
        if (typeof entry !== 'string') return { ok: false, field: 'featuredUtilities.items', reason: 'Each utility ID must be a string.' };
        const ref = entry.trim();
        const validView = ref.startsWith('view:') && KNOWN_UTILITY_VIEW_IDS.has(ref);
        const validTool = !ref.startsWith('view:') && ref.length <= 80 && TOOL_SLUG.test(ref);
        if (!validView && !validTool) {
          return { ok: false, field: 'featuredUtilities.items', reason: `Invalid utility reference "${entry}".` };
        }
        if (!dedup.includes(ref)) dedup.push(ref);
      }
      if (!dedup.length) {
        return { ok: false, field: 'featuredUtilities.items', reason: 'Pick at least one utility, or choose "none" to hide the featured row.' };
      }
      if (dedup.length > FIRST_EXPERIENCE_MAX_ITEMS) {
        return { ok: false, field: 'featuredUtilities.items', reason: `Featured utilities may list at most ${FIRST_EXPERIENCE_MAX_ITEMS} items.` };
      }
      featuredUtilities = { mode: 'custom', items: dedup };
    } else {
      featuredUtilities = { mode };
    }
  }

  // 5. welcome
  let welcome: WelcomeNoticePolicy = { mode: 'default' };
  if (raw.welcome !== undefined) {
    if (!isRec(raw.welcome) || typeof raw.welcome.mode !== 'string' || !WELCOME_MODES.has(raw.welcome.mode)) {
      return { ok: false, field: 'welcome', reason: 'welcome.mode must be "default", "custom" or "none".' };
    }
    const mode = raw.welcome.mode as WelcomeNoticeMode;
    if (mode === 'custom') {
      const title = typeof raw.welcome.title === 'string' ? raw.welcome.title.trim() : '';
      if (!title || title.length > WELCOME_TITLE_MAX || hasControlOrMarkup(title)) {
        return { ok: false, field: 'welcome.title', reason: `Enter a plain-text welcome heading (1 to ${WELCOME_TITLE_MAX} characters, no HTML).` };
      }
      const body = typeof raw.welcome.body === 'string' ? raw.welcome.body.trim() : '';
      if (body.length > WELCOME_BODY_MAX || (body && hasControlOrMarkup(body))) {
        return { ok: false, field: 'welcome.body', reason: `Welcome text must be plain text (at most ${WELCOME_BODY_MAX} characters, no HTML).` };
      }
      const ctaLabel = typeof raw.welcome.ctaLabel === 'string' ? raw.welcome.ctaLabel.trim() : '';
      const ctaHref = typeof raw.welcome.ctaHref === 'string' ? raw.welcome.ctaHref.trim() : '';
      if ((ctaLabel && !ctaHref) || (!ctaLabel && ctaHref)) {
        return { ok: false, field: 'welcome.ctaHref', reason: 'Provide both an action button label and link URL, or leave both blank.' };
      }
      if (ctaLabel) {
        if (ctaLabel.length > WELCOME_CTA_LABEL_MAX || hasControlOrMarkup(ctaLabel)) {
          return { ok: false, field: 'welcome.ctaLabel', reason: `Action label must be plain text (at most ${WELCOME_CTA_LABEL_MAX} characters, no HTML).` };
        }
        if (!safeHref(ctaHref)) {
          return { ok: false, field: 'welcome.ctaHref', reason: 'Action URL must be a relative path (/... or #/...) or an http(s) address.' };
        }
      }
      welcome = {
        mode: 'custom',
        title,
        ...(body ? { body } : {}),
        ...(ctaLabel && ctaHref ? { ctaLabel, ctaHref } : {}),
      };
    } else {
      welcome = { mode };
    }
  }

  // 6. firstPiece
  let firstPiece: FirstPiecePolicy = { mode: 'default' };
  if (raw.firstPiece !== undefined) {
    if (!isRec(raw.firstPiece) || typeof raw.firstPiece.mode !== 'string' || !FIRST_PIECE_MODES.has(raw.firstPiece.mode)) {
      return { ok: false, field: 'firstPiece', reason: 'firstPiece.mode must be "default", "off" or "custom".' };
    }
    const mode = raw.firstPiece.mode as FirstPieceMode;
    if (mode === 'custom') {
      const toolId = typeof raw.firstPiece.toolId === 'string' ? raw.firstPiece.toolId.trim() : '';
      if (!toolId || !FIRST_PIECE_TOOL_SLUG.test(toolId)) {
        return { ok: false, field: 'firstPiece.toolId', reason: 'Enter a lowercase tool slug (1 to 64 characters) for a custom starter piece.' };
      }
      let templateId: string | undefined;
      if (raw.firstPiece.templateId !== undefined) {
        if (typeof raw.firstPiece.templateId !== 'string') {
          return { ok: false, field: 'firstPiece.templateId', reason: 'Starter template ID must be a string slug.' };
        }
        const trimmedTemplate = raw.firstPiece.templateId.trim();
        if (trimmedTemplate) {
          if (!FIRST_PIECE_TEMPLATE_SLUG.test(trimmedTemplate)) {
            return { ok: false, field: 'firstPiece.templateId', reason: 'Starter template slug may use lowercase letters, numbers, hyphens and underscores (up to 64 characters).' };
          }
          templateId = trimmedTemplate;
        }
      }
      firstPiece = {
        mode: 'custom',
        toolId,
        ...(templateId ? { templateId } : {}),
      };
    } else {
      firstPiece = { mode };
    }
  }

  const updatedAt = meta?.updatedAt ?? (typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined);
  const updatedBy = meta?.updatedBy ?? (typeof raw.updatedBy === 'string' ? raw.updatedBy : undefined);
  return {
    ok: true,
    policy: {
      theme,
      defaultView,
      featuredTools,
      featuredUtilities,
      welcome,
      firstPiece,
      ...(updatedAt ? { updatedAt } : {}),
      ...(updatedBy ? { updatedBy } : {}),
    },
  };
}

/** True when any section differs from the built-in default. */
export function hasFirstExperienceOpinion(p: FirstExperiencePolicy | FirstExperienceExport | null | undefined): boolean {
  if (!p) return false;
  if (p.theme && p.theme.mode !== 'user') return true;
  if (p.defaultView && p.defaultView.mode !== 'user') return true;
  if (p.featuredTools && p.featuredTools.mode !== 'pack') return true;
  if (p.featuredUtilities && p.featuredUtilities.mode !== 'default') return true;
  if (p.welcome && p.welcome.mode !== 'default') return true;
  if (p.firstPiece && p.firstPiece.mode !== 'default') return true;
  return false;
}

/** Compact export omitting default sections; undefined when everything is at defaults. */
export function firstExperienceExport(p: FirstExperiencePolicy | null | undefined): FirstExperienceExport | undefined {
  if (!p || !hasFirstExperienceOpinion(p)) return undefined;
  return {
    ...(p.theme.mode !== 'user' ? { theme: { ...p.theme } } : {}),
    ...(p.defaultView.mode !== 'user' ? { defaultView: { ...p.defaultView } } : {}),
    ...(p.featuredTools.mode !== 'pack'
      ? { featuredTools: p.featuredTools.items ? { mode: p.featuredTools.mode, items: [...p.featuredTools.items] } : { mode: p.featuredTools.mode } }
      : {}),
    ...(p.featuredUtilities.mode !== 'default'
      ? { featuredUtilities: p.featuredUtilities.items ? { mode: p.featuredUtilities.mode, items: [...p.featuredUtilities.items] } : { mode: p.featuredUtilities.mode } }
      : {}),
    ...(p.welcome.mode !== 'default' ? { welcome: { ...p.welcome } } : {}),
    ...(p.firstPiece && p.firstPiece.mode !== 'default' ? { firstPiece: { ...p.firstPiece } } : {}),
  };
}

/**
 * Project the instance's first-experience policy for a specific caller's org-config.
 * Filters tool slugs to tools visible to this caller so hidden tools are never
 * advertised, and omits shelf curations for partner-programme callers whose home
 * shelf is their published templates.
 */
export function projectFirstExperience(
  p: FirstExperiencePolicy | null | undefined,
  isToolVisible: (toolId: string) => boolean,
  opts?: { programmeScoped?: boolean },
): OrgFirstExperience | undefined {
  if (!p || !hasFirstExperienceOpinion(p)) return undefined;
  const out: OrgFirstExperience = {};

  if (p.theme.mode !== 'user') out.theme = { ...p.theme };
  if (!opts?.programmeScoped && p.defaultView.mode !== 'user') out.defaultView = { ...p.defaultView };

  if (!opts?.programmeScoped && p.featuredTools.mode !== 'pack') {
    if (p.featuredTools.mode === 'none') {
      out.featuredTools = { mode: 'none' };
    } else if (p.featuredTools.items) {
      const visible = p.featuredTools.items.filter((id) => isToolVisible(id));
      out.featuredTools = visible.length ? { mode: 'custom', items: visible } : { mode: 'none' };
    }
  }

  if (!opts?.programmeScoped && p.featuredUtilities.mode !== 'default') {
    if (p.featuredUtilities.mode === 'none') {
      out.featuredUtilities = { mode: 'none' };
    } else if (p.featuredUtilities.items) {
      const visible = p.featuredUtilities.items.filter((ref) => ref.startsWith('view:') || isToolVisible(ref));
      out.featuredUtilities = visible.length ? { mode: 'custom', items: visible } : { mode: 'none' };
    }
  }

  if (!opts?.programmeScoped && p.welcome.mode !== 'default') {
    out.welcome = { ...p.welcome };
  }

  if (!opts?.programmeScoped && p.firstPiece && p.firstPiece.mode !== 'default') {
    if (p.firstPiece.mode === 'off') {
      out.firstPiece = { mode: 'off' };
    } else if (p.firstPiece.mode === 'custom' && p.firstPiece.toolId && isToolVisible(p.firstPiece.toolId)) {
      out.firstPiece = {
        mode: 'custom',
        toolId: p.firstPiece.toolId,
        ...(p.firstPiece.templateId ? { templateId: p.firstPiece.templateId } : {}),
      };
    }
  }

  return Object.keys(out).length ? out : undefined;
}
