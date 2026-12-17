import { effectiveLinks, type CreativeDetail, type CreativeListItem, type FormatPreset } from '@motion-studio/shared';
import { z } from 'zod';
import { creativeArg, creativePath, jsonResult, projectArg, projectPath, routes, wsArg, wsPath, type AtCreative, type AtProject, type AtWs } from './common.ts';
import { textResult, type AddMcpTool, type McpContext } from './registry.ts';

/**
 * Remote MCP, Task 7 (spec §5.4): creatives, formats and variants, through the routes the app uses. Creating a creative
 * never starts the server's agent (`generate: false`): the person's own Claude writes its first version in a draft. The
 * creative routes take the creative's lock for the person (`via: 'mcp'`) as the app's changes do.
 */

const P = '/api/w/:ws/projects/:slug';
const C = `${P}/creatives/:c`;
const enc = encodeURIComponent;

/** The brief's fields a tool may write (no store pack, no languages: those stay in the app this round). */
const briefFields = {
  goal: z.string().min(1).describe('what the creative must achieve'),
  message: z.string().optional().describe('the key message'),
  formats: z.array(z.string().min(1)).min(1).describe('format ids from list_formats (an id may be followed by @2, @3… for a second instance)'),
  format_labels: z.record(z.string(), z.string().min(1).max(60)).optional().describe('a label per format id, e.g. { "instagram-story-9x16": "Teaser" }'),
  duration_sec: z.number().int().min(1).max(600).nullable().optional().describe('target duration in seconds (null: none)'),
  assets: z.array(z.string()).optional().describe('Assets files (paths under assets/) the creative should use'),
  notes: z.string().optional(),
};
type BriefArgs = { goal: string; message?: string; formats: string[]; format_labels?: Record<string, string>; duration_sec?: number | null; assets?: string[]; notes?: string };

/** A creative's detail as the person's Claude reads it: brief, primary formats, links, versions, variants. */
export function detailView(d: CreativeDetail) {
  const b = d.creative.brief;
  const links = effectiveLinks(b.links, b.formats);
  return {
    slug: d.slug, title: d.creative.title, status: d.creative.status, ...(d.creative.archivedAt ? { archivedAt: d.creative.archivedAt } : {}),
    brief: { goal: b.goal, message: b.message, durationSec: b.durationSec, notes: b.notes, assets: b.assets, formats: b.formats, formatLabels: b.formatLabels ?? {} },
    primaryFormats: b.formats.filter((f) => !Object.hasOwn(links, f)),
    links, exportPicks: d.creative.exportPicks ?? {},
    versions: d.versions.map((v) => ({
      n: v.n, status: v.status, origin: v.origin ?? 'agent', ...(v.author ? { author: v.author } : {}), createdAt: v.createdAt, request: v.request,
      formats: [...new Set([...(v.compositions ?? []).map((c) => c.format), ...v.outputs.map((o) => o.format)])],
      ...(v.problems.length ? { problems: v.problems } : {}),
    })),
    ...(d.variants ? { variants: d.variants } : {}),
    ...(d.subtitles ? { subtitles: d.subtitles.map((s) => ({ lang: s.lang, hash: s.hash })) } : {}),
  };
}

const detailResult = (head: string, d: CreativeDetail) => jsonResult(head, detailView(d));

async function detailOf(ctx: McpContext, a: AtCreative): Promise<CreativeDetail> {
  return ctx.call<CreativeDetail>('GET', await creativePath(ctx, a));
}

export function registerCreativeTools(add: AddMcpTool): void {
  // ---- creatives ----
  add({
    name: 'list_creatives',
    description: 'The creatives of a project (slug, title, status, formats, number of versions). `archived: true` lists the archived ones instead.',
    routes: routes(`GET ${P}/creatives`),
    input: { workspace: wsArg, project: projectArg, archived: z.boolean().optional() },
    run: async (ctx, a: AtProject & { archived?: boolean }) => {
      const list = await ctx.call<CreativeListItem[]>('GET', `${await projectPath(ctx, a)}/creatives${a.archived ? '?archived=1' : ''}`);
      const rows = list.map((c) => (c.ok
        ? `- ${c.title} (creative ${c.slug}): ${c.status}, ${c.versions} version(s), formats ${c.formats.join(', ')}`
        : `- ${c.slug}: cannot be read (${c.error})`));
      return textResult(rows.length ? rows.join('\n') : `No ${a.archived ? 'archived ' : ''}creatives in ${a.project}.`);
    },
  });

  add({
    name: 'create_creative',
    description: 'Creates a creative from a title and a brief, with no version yet: nothing is generated and the server\'s agent does not start. '
      + 'Write its first version yourself with open_draft. Formats come from list_formats. Writing the brief here starts no analysis of a video in `assets`: the app analyses it, by its own rules, at the creative\'s first turn in the app, or analyze_video does it when the person asks.',
    routes: routes(`POST ${P}/creatives`, `GET ${C}`),
    input: { workspace: wsArg, project: projectArg, title: z.string().min(1).max(200), ...briefFields },
    run: async (ctx, a: AtProject & BriefArgs & { title: string }) => {
      const brief = {
        goal: a.goal, message: a.message ?? '', formats: a.formats, durationSec: a.duration_sec ?? null, assets: a.assets ?? [], notes: a.notes ?? '',
        ...(a.format_labels ? { formatLabels: a.format_labels } : {}),
      };
      // Never `generate: true`: the server's agent stays out of the remote MCP's work.
      const r = await ctx.call<{ slug: string; groupError?: string }>('POST', `${await projectPath(ctx, a)}/creatives`, { title: a.title, brief, generate: false });
      const d = await detailOf(ctx, { ...a, creative: r.slug });
      return detailResult(`Created creative ${a.title} (creative ${r.slug}), with no version yet: open_draft to write its first one.${r.groupError ? ` Its variants could not be made: ${r.groupError}` : ''}`, d);
    },
  });

  add({
    name: 'get_creative',
    description: 'A creative: its brief, primary formats (the ones a version holds; a linked format follows its primary), links, export picks (★), versions and variants.',
    routes: routes(`GET ${C}`),
    input: { workspace: wsArg, project: projectArg, creative: creativeArg },
    run: async (ctx, a: AtCreative) => detailResult(`Creative ${a.creative}.`, await detailOf(ctx, a)),
  });

  add({
    name: 'update_creative',
    description: 'Changes a creative\'s title or brief. Only the fields given change; `formats` replaces the list (add formats from list_formats, reorder or remove). '
      + 'Writing the brief here starts no analysis of a video added to `assets`: the app analyses it, by its own rules, at the creative\'s first turn in the app (one with no version yet), or analyze_video does it when the person asks.',
    routes: routes(`GET ${C}`, `PUT ${C}`),
    input: {
      workspace: wsArg, project: projectArg, creative: creativeArg, title: z.string().min(1).max(200).optional(),
      goal: briefFields.goal.optional(), message: briefFields.message, formats: briefFields.formats.optional(), format_labels: briefFields.format_labels,
      duration_sec: briefFields.duration_sec, assets: briefFields.assets, notes: briefFields.notes,
    },
    run: async (ctx, a: AtCreative & Partial<BriefArgs> & { title?: string }) => {
      const touched = [a.goal, a.message, a.formats, a.format_labels, a.duration_sec, a.assets, a.notes].some((x) => x !== undefined);
      let brief: Record<string, unknown> | undefined;
      if (touched) {
        const { agentFormatLabels: _agent, ...stored } = (await detailOf(ctx, a)).creative.brief;
        const formats = a.formats ?? stored.formats;
        const labels = a.format_labels ?? stored.formatLabels;
        brief = {
          ...stored, formats,
          ...(a.goal !== undefined ? { goal: a.goal } : {}), ...(a.message !== undefined ? { message: a.message } : {}),
          ...(a.duration_sec !== undefined ? { durationSec: a.duration_sec } : {}), ...(a.assets !== undefined ? { assets: a.assets } : {}),
          ...(a.notes !== undefined ? { notes: a.notes } : {}),
          formatLabels: Object.fromEntries(Object.entries(labels ?? {}).filter(([k]) => formats.includes(k))),
        };
      }
      await ctx.call('PUT', await creativePath(ctx, a), { ...(a.title !== undefined ? { title: a.title } : {}), ...(brief ? { brief } : {}) });
      return detailResult(`Updated ${a.creative}.`, await detailOf(ctx, a));
    },
  });

  add({
    name: 'set_format_links',
    description: 'Links a format to a primary one of the same creative (`primary`), or unlinks it (null). A linked format is not written: it follows its primary\'s composition.',
    routes: routes(`PUT ${C}/links`),
    input: { workspace: wsArg, project: projectArg, creative: creativeArg, format: z.string().describe('the follower format id'), primary: z.string().nullable() },
    run: async (ctx, a: AtCreative & { format: string; primary: string | null }) => {
      const d = await ctx.call<CreativeDetail>('PUT', `${await creativePath(ctx, a)}/links`, { follower: a.format, primary: a.primary });
      return detailResult(a.primary ? `${a.format} now follows ${a.primary}.` : `${a.format} is its own primary now.`, d);
    },
  });

  add({
    name: 'set_export_picks',
    description: 'Picks the version a format exports (★); `version: null` goes back to the default (its latest).',
    routes: routes(`PUT ${C}/export-picks`),
    input: { workspace: wsArg, project: projectArg, creative: creativeArg, format: z.string(), version: z.number().int().min(1).nullable() },
    run: async (ctx, a: AtCreative & { format: string; version: number | null }) => {
      const d = await ctx.call<CreativeDetail>('PUT', `${await creativePath(ctx, a)}/export-picks`, { format: a.format, version: a.version });
      return detailResult(`${a.format} exports ${a.version === null ? 'its latest version' : `v${a.version}`}.`, d);
    },
  });

  const groupArg = z.boolean().optional().describe('on variant A of a group: the whole group (required there)');
  for (const [name, verb, method, suffix, description] of [
    ['archive_creative', 'Archived', 'POST', '/archive', 'Archives a creative (it leaves the list; unarchive_creative brings it back). Ask the person first.'],
    ['unarchive_creative', 'Restored', 'POST', '/unarchive', 'Brings an archived creative back to the project\'s list.'],
    ['delete_creative', 'Moved to the Trash', 'DELETE', '', 'Deletes a creative (to the Trash, where an admin can restore it). Ask the person first, naming the creative.'],
  ] as const) {
    add({
      name, description,
      routes: routes(`${method} ${C}${suffix}`),
      input: { workspace: wsArg, project: projectArg, creative: creativeArg, ...(name === 'unarchive_creative' ? {} : { whole_group: groupArg }) },
      run: async (ctx, a: AtCreative & { whole_group?: boolean }) => {
        await ctx.call(method, `${await creativePath(ctx, a)}${suffix}${a.whole_group ? '?all=1' : ''}`);
        return textResult(`${verb}: ${a.creative}${a.whole_group ? ' and its group' : ''}.`);
      },
    });
  }

  // ---- formats ----
  add({
    name: 'list_formats',
    description: 'The workspace\'s format catalog: id, name, size, kind (video or image), channel, and the custom formats. A creative\'s brief names formats by id.',
    routes: routes('GET /api/w/:ws/formats'),
    input: { workspace: wsArg, channel: z.string().optional().describe('only this channel (e.g. instagram, custom)') },
    run: async (ctx, a: AtWs & { channel?: string }) => {
      const { presets } = await ctx.call<{ presets: FormatPreset[] }>('GET', `${await wsPath(ctx, a)}/formats`);
      const shown = presets.filter((p) => !p.hidden && (a.channel === undefined || p.channel.toLowerCase() === a.channel.toLowerCase()));
      return textResult(shown.map((p) => `- ${p.id}: ${p.name}, ${p.width}×${p.height} ${p.kind}${p.maxDurationSec ? `, up to ${p.maxDurationSec} s` : ''} (${p.channel})`).join('\n') || 'No formats.');
    },
  });

  const customInput = {
    name: z.string().min(1).max(60), kind: z.enum(['video', 'image']), width: z.number().int().min(16).max(8192), height: z.number().int().min(16).max(8192),
    max_duration_sec: z.number().int().min(1).optional().describe('videos only: the longest duration'),
  };
  type CustomArgs = { name: string; kind: 'video' | 'image'; width: number; height: number; max_duration_sec?: number };
  const customBody = (a: CustomArgs) => ({ name: a.name, kind: a.kind, width: a.width, height: a.height, ...(a.max_duration_sec !== undefined ? { maxDurationSec: a.max_duration_sec } : {}) });
  add({
    name: 'create_custom_format',
    description: 'Adds a custom format to the workspace\'s catalog (a video\'s sides must be even). Its id is answered.',
    routes: routes('POST /api/w/:ws/formats/custom'),
    input: { workspace: wsArg, ...customInput },
    run: async (ctx, a: AtWs & CustomArgs) => {
      const r = await ctx.call<{ preset: FormatPreset }>('POST', `${await wsPath(ctx, a)}/formats/custom`, customBody(a));
      return jsonResult(`Added the custom format ${r.preset.name} (id ${r.preset.id}).`, r.preset);
    },
  });

  add({
    name: 'update_custom_format',
    description: 'Changes a custom format (all its fields). A size already used by a version cannot change.',
    routes: routes('PUT /api/w/:ws/formats/custom/:id'),
    input: { workspace: wsArg, id: z.string(), ...customInput },
    run: async (ctx, a: AtWs & CustomArgs & { id: string }) => {
      const r = await ctx.call<{ preset: FormatPreset }>('PUT', `${await wsPath(ctx, a)}/formats/custom/${enc(a.id)}`, customBody(a));
      return jsonResult(`Updated the custom format ${a.id}.`, r.preset);
    },
  });

  add({
    name: 'delete_custom_format',
    description: 'Deletes a custom format from the catalog. Ask the person first.',
    routes: routes('DELETE /api/w/:ws/formats/custom/:id'),
    input: { workspace: wsArg, id: z.string() },
    run: async (ctx, a: AtWs & { id: string }) => {
      await ctx.call('DELETE', `${await wsPath(ctx, a)}/formats/custom/${enc(a.id)}`);
      return textResult(`Deleted the custom format ${a.id}.`);
    },
  });

  // ---- variants ----
  const letter = z.string().regex(/^[a-z]{1,3}$/i).describe('the variant\'s letter (a, b, c…)');
  add({
    name: 'create_variant',
    description: 'Makes variants of a creative (a group A, B, C…): `count` new ones, each with an optional `direction` (what makes it different). '
      + 'Nothing is generated: write each variant\'s version with open_draft on its own slug.',
    routes: routes(`POST ${C}/variants`),
    input: {
      workspace: wsArg, project: projectArg, creative: creativeArg,
      count: z.number().int().min(1).optional().describe('with no group yet: the size of the group, A included (at least 2); on a group: how many to add'),
      directions: z.array(z.string().nullable()).optional().describe('one per variant, in order (with no group yet the first is A\'s)'),
      base_from: z.object({ slug: z.string(), version: z.number().int().min(1) }).optional().describe('start every new variant from that member\'s version'),
    },
    run: async (ctx, a: AtCreative & { count?: number; directions?: Array<string | null>; base_from?: { slug: string; version: number } }) => {
      const d = await ctx.call<CreativeDetail>('POST', `${await creativePath(ctx, a)}/variants`, {
        ...(a.count !== undefined ? { count: a.count } : {}), ...(a.directions ? { directions: a.directions } : {}), ...(a.base_from ? { baseFrom: a.base_from } : {}),
      });
      return detailResult('Variants made.', d);
    },
  });

  for (const [name, action, verb, description] of [
    ['discard_variant', 'discard', 'Discarded', 'Discards a variant of a group (restore_variant brings it back).'],
    ['restore_variant', 'restore', 'Restored', 'Brings a discarded variant back into its group.'],
    ['use_variant_for_all', 'use-for-all', 'Picked for every format', 'Picks a variant for every format of the group\'s export.'],
  ] as const) {
    add({
      name, description,
      routes: routes(`POST ${C}/variants/:l/${action}`),
      input: { workspace: wsArg, project: projectArg, creative: creativeArg, letter },
      run: async (ctx, a: AtCreative & { letter: string }) => {
        const d = await ctx.call<CreativeDetail>('POST', `${await creativePath(ctx, a)}/variants/${enc(a.letter.toLowerCase())}/${action}`);
        return detailResult(`${verb}: variant ${a.letter.toUpperCase()}.`, d);
      },
    });
  }

  add({
    name: 'set_variant_pick',
    description: 'Picks which variant (and version) a format of the group exports (★); `pick: null` clears it.',
    routes: routes(`PUT ${C}/variants/picks/:formatId`),
    input: {
      workspace: wsArg, project: projectArg, creative: creativeArg, format: z.string(),
      pick: z.object({ slug: z.string().describe('the variant\'s creative slug'), version: z.number().int().min(1) }).nullable(),
    },
    run: async (ctx, a: AtCreative & { format: string; pick: { slug: string; version: number } | null }) => {
      const d = await ctx.call<CreativeDetail>('PUT', `${await creativePath(ctx, a)}/variants/picks/${enc(a.format)}`, a.pick);
      return detailResult(a.pick ? `${a.format} exports ${a.pick.slug} v${a.pick.version}.` : `${a.format}'s pick is cleared.`, d);
    },
  });

  add({
    name: 'set_variant_layout',
    description: 'How the app shows a group: by variant or by format.',
    routes: routes(`PUT ${C}/variants/layout`),
    input: { workspace: wsArg, project: projectArg, creative: creativeArg, layout: z.enum(['variant', 'format']) },
    run: async (ctx, a: AtCreative & { layout: 'variant' | 'format' }) => {
      const d = await ctx.call<CreativeDetail>('PUT', `${await creativePath(ctx, a)}/variants/layout`, { layout: a.layout });
      return detailResult(`The group is shown by ${a.layout}.`, d);
    },
  });

  add({
    name: 'set_variant_direction',
    description: 'Sets a variant\'s direction: the sentence that says how it differs from the others.',
    routes: routes(`PUT ${C}/variants/:l/direction`),
    input: { workspace: wsArg, project: projectArg, creative: creativeArg, letter, direction: z.string() },
    run: async (ctx, a: AtCreative & { letter: string; direction: string }) => {
      const d = await ctx.call<CreativeDetail>('PUT', `${await creativePath(ctx, a)}/variants/${enc(a.letter.toLowerCase())}/direction`, { direction: a.direction });
      return detailResult(`Variant ${a.letter.toUpperCase()}'s direction is set.`, d);
    },
  });
}
