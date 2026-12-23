import { CONTEXT_MD, compositionSchemaFile } from '../../project-template.ts';

/**
 * Remote MCP (spec §5.3): what the person's Claude learns. The server `instructions` (at most 4 096 characters) say what
 * Motion Studio is, the draft loop, the paid-service rule and "call `guide` first"; `guide` serves the composition contract,
 * the JSON schema by section, the review loop and the paid-service protocol, adapted from the plugin's skill for remote
 * tools (drafts on the server instead of a local clone). Written for the model, in English, like the plugin's skill.
 */

export const MCP_INSTRUCTIONS = `Motion Studio is a server a team shares to make motion-graphics videos and images. Workspaces hold projects; a project holds a brand kit, Assets (its files) and **creatives**. A creative has one brief, several **formats** (sizes such as instagram-post-1x1) and a history of **versions**; each version holds one composition per format (\`composition.json\` plus its files). You act as the signed-in person, with their role in each workspace: viewers can read only.

When the person has not said which workspace and project to work in and more than one could fit, ask them which one, naming the candidates, before uploading, creating or changing anything. Never guess from a name.

Call \`guide\` first (topic \`start\`), and read \`guide\` topic \`contract\` before writing any composition.

How you change a creative (the draft loop):
1. \`open_draft\` takes the creative's lock for the person (colleagues see it as theirs, "via Claude") and gives you a private working copy of the latest version's compositions.
2. Change it with \`list_files\`, \`read_file\`, \`write_file\`, \`edit_file\`, \`delete_file\`, \`copy_from_assets\`.
3. \`validate_draft\` until it reports no problem; \`preview_draft\` gives a link the person can open to watch it.
4. \`save_draft\` with a short message: it becomes a new version, labelled "Claude" in the app. \`discard_draft\` drops the draft instead.
If a colleague changed the creative meanwhile, \`save_draft\` names the conflicting files. For each: \`rebase_draft\` with \`take_server\` (your draft takes the server's version), re-read it, re-apply your change, save again; or, only after asking the person, \`overwrite\` it. Nothing a colleague made is ever overwritten silently. The lock lapses after 15 minutes without a call; the draft is kept, and \`open_draft\` takes the lock again.

Paid services (images, voices, sound effects, music, paid transcription) spend the workspace's budget. Called without \`confirm\` they only answer the estimated cost: tell the person and ask. Call again with \`confirm: true\` and the \`max_usd\` the estimate gave only after they say yes. Never confirm a paid call by yourself. \`analyze_video\` is the exception: it starts at once on the workspace's Claude account, and asks before a paid transcription.

New creatives, briefs and formats are made with the project tools, never by writing files:
- projects and creatives: \`create_project\`, \`get_project\`, \`list_creatives\`, \`create_creative\` (no version yet: write it with \`open_draft\`), \`get_creative\`, \`update_creative\`, \`list_formats\`, \`create_variant\`;
- versions: \`list_versions\`, \`read_version\`, \`preview_version\`, \`duplicate_format\`;
- Assets and brand: \`list_assets\`, \`read_asset\`, \`upload_link\` (files from the person's computer), \`import_from_url\`, \`get_brand\` (edit it with \`open_brand_draft\`);
- a video: \`analyze_video\` has the server's Claude describe and transcribe it, \`get_video_analysis\` reads the result; both answer links to watch and download. Use it instead of analysing or transcribing yourself, also for a video attached to the chat, unless the person asks you to do it. Pass on any question it asks;
- \`export\` answers download links; review: \`check_feedback\`, \`share_with_client\`, \`reply\`; locks: \`list_locks\`, \`request_takeover\`;
- long work answers \`{ job, done: false }\` when not done in about 200 s: \`wait_job\`.
To send a file attached to the chat, get an \`upload_link\` and send the file yourself with \`curl -F file=@<path> <url>\` if you have an environment for it. If the network refuses the server's domain, pass on the steps \`upload_link\` answers to allow it in claude.ai (Settings → Capabilities), and give them the link to use by hand.

Translations and the server's own agent stay in the app (video analysis is the one exception). Motion Studio renders compositions itself: never render media or install renderers.

When the person works with a client review link, reply to every client note in the link's language (\`guide\` topic \`review\`).

Answer in the person's language and name things as the app does: creative, version, format, brand kit, review link.`;

const START = `# Motion Studio: getting started

Motion Studio is a server a team shares. **Workspaces** hold **projects**; you reach every workspace the signed-in person belongs to, with their role there (admin, member or viewer; a viewer reads only). A project holds:
- the **brand kit** (\`brand/brand-kit.json\`: colors, fonts, logos, tone, dos and don'ts) and \`brand/guidelines.md\`;
- the **Assets** (\`assets/\`): images, videos, audio and fonts the compositions may use;
- **creatives**: one brief, several **formats** and a history of **versions**. Each version holds one composition per primary format. A format linked to another follows its primary: never write it.

## First calls
- \`whoami\`: who you act for, and their workspaces with the role in each.
- \`list_projects\`: the projects of every workspace (or of one).
- \`guide\` topic \`contract\`: the composition contract. Read it before writing a composition. Topic \`schema\`: the JSON Schema of \`composition.json\`, by section.

## Changing a creative: the draft loop
1. \`open_draft(creative)\` takes the creative's lock for the person and gives you their private draft, seeded from the latest version's compositions (and the creative's \`work/\`). \`open_brand_draft(project)\` does the same for the brand kit. Re-opening returns the same draft.
2. Work in the draft: \`list_files\`, \`read_file\`, \`write_file\` (text or base64, at most 5 MiB a call), \`edit_file\`, \`delete_file\`, and \`copy_from_assets\` to copy an Assets file into a composition's \`assets/\`.
   - Writable: \`compositions/<primary format>/**\` and \`work/**\` (not \`work/editor/**\` nor \`work/tmp/**\`); in the brand draft only \`brand/brand-kit.json\` and \`brand/guidelines.md\`.
   - Write only the formats you change: the others are carried over from the latest version.
3. \`validate_draft\`: the server's own check of the contract. Fix every problem it lists.
4. \`preview_draft\`: a link (30 minutes, no sign-in) the person opens to watch the draft play.
5. \`save_draft\` with a short \`message\` saying what changed: the draft becomes version N+1, labelled «Claude · <name>» in the app, the lock is released and the draft deleted. \`discard_draft\` drops it.

### When colleagues work too
- The lock tells colleagues the person is editing. Each draft tool keeps it; after 15 minutes without a call it lapses (the draft is kept). A colleague may take it after 10 idle minutes, or 2 minutes after asking with no answer. The next call tells you; \`open_draft\` takes it again when it is free.
- A file you changed that also changed on the server since your draft was seeded is a conflict: \`save_draft\` and \`rebase_draft\` refuse, move nothing and name each one. For each: \`rebase_draft\` with \`take_server\` (format ids or draft paths) puts the server's version in your draft and drops your edit to it; read it again, re-apply your change on that content, then \`save_draft\`. Or, only after asking the person, \`overwrite\` (same names) keeps your side over the colleague's. A name in both is refused.

## The other tools
- Projects: \`create_project\`, \`get_project\`, \`update_project\`, \`get_integrity\` and \`accept_integrity\` (only after the person confirms), \`recent_creatives\`.
- Creatives: \`list_creatives\`, \`create_creative\` (title and brief; no version and nothing generated: write v1 with \`open_draft\`), \`get_creative\`, \`update_creative\`, \`set_format_links\`, \`set_export_picks\`, \`archive_creative\`, \`unarchive_creative\`, \`delete_creative\` (ask first).
- Formats: \`list_formats\`, \`create_custom_format\`, \`update_custom_format\`, \`delete_custom_format\`.
- Variants: \`create_variant\` (nothing generated: draft each variant on its own slug), \`discard_variant\`, \`restore_variant\`, \`use_variant_for_all\`, \`set_variant_pick\`, \`set_variant_layout\`, \`set_variant_direction\`.
- Versions: \`list_versions\`, \`read_version\` (paged), \`preview_version\`, \`restore_version\`, \`duplicate_format\`.
- Assets: \`list_assets\`, \`read_asset\`, \`update_asset\`, \`delete_asset\`, \`register_assets\`, \`upload_link\` and \`upload_status\` (files from the person's computer), \`import_from_url\`.
- Videos: \`analyze_video\` (the server's Claude watches a video of assets/ and transcribes it, on the workspace's Claude account), \`get_video_analysis\` (the result again, with fresh links). To analyse a file attached to the chat, send it first with \`upload_link\`. Do not analyse or transcribe it yourself, even if you can, unless the person asks: the team finds the server's analysis next to the video in the app.
- Brand: \`get_brand\`, \`fonts_fetch\`; edit the kit with \`open_brand_draft\`.
- Services: \`generate_image\`, \`generate_video\`, \`tts\`, \`sound_effect\`, \`music\` (paid: \`guide\` topic \`paid\`), \`list_voices\`, \`stock_search\`, \`stock_download\`.
- Subtitles: \`start_subtitles\`, \`get_subtitles\`, \`update_subtitles\`, \`mark_subtitles_timing_checked\`.
- \`export\`: download links for the person (24 h). Review: \`create_review_link\`, \`set_review_link_status\`, \`regenerate_review_link\`, \`share_with_client\`, \`check_feedback\`, \`reply\`.
- Locks: \`list_locks\`, \`lock\`, \`unlock\`, \`request_takeover\`, \`answer_takeover\`. Jobs: \`wait_job\`, \`cancel_job\`. Read-outs: \`get_budget\`, \`get_usage\`, \`render_engine_status\`.
- Long work (exports, generations, subtitles, video analyses, a review round) waits about 200 s; if it is not done the answer is \`{ job, done: false }\`: call \`wait_job\`.

## Rules that are never broken
- Never confirm a paid call by yourself (\`guide\` topic \`paid\`).
- Reply to every client note in the review link's language (\`guide\` topic \`review\`).
- Never render media and never install renderers: Motion Studio renders the compositions itself.
- Translations, brief sessions and the server's own agent stay in the app. \`analyze_video\` is the only tool that puts the server's Claude to work.

Answer in the person's language. Name things as the app does: creative, version, format, brand kit, review link.`;

const REVIEW = `# The client review loop

A creative's review link is where a client watches a version and leaves notes pinned to a moment and a point. The person creates it (\`create_review_link\`, or the app's Client tab) and shares the link themselves: the client is never told by Motion Studio.

1. \`check_feedback\`: the client's notes (with their ids), decisions and replies so far, and the link's language. If the client has not finished the round, tell the person what is there and ask before applying it.
2. Apply the notes in a draft: \`open_draft\`, change the compositions, \`validate_draft\` until it is clean, \`preview_draft\` for the person, then \`save_draft\` with a message summing up the changes.
3. \`share_with_client\` with the new version and a short changelog **in the link's language**, without \`confirm\`: it answers what would be published. Show it to the person, and call again with \`confirm: true\` only if they agree.
4. \`reply\` to **every** note, in the link's language: \`resolved\` when the new version deals with it, \`answered\` (with the reason) for a reply without a change.

Never leave a note without a reply, and never reply in another language than the link's.`;

const PAID = `# Paid services

\`generate_image\`, \`generate_video\`, \`tts\`, \`sound_effect\`, \`music\` and a paid \`start_subtitles\` run on the workspace's provider keys and spend its budget.

The protocol, always:
1. Call the tool **without** \`confirm\`. It only answers the estimated cost (and the budget's warning when the workspace is at 80% or more). Nothing runs, nothing is spent.
2. Tell the person the cost and ask.
3. Only after they say yes, call again with \`confirm: true\` and the \`max_usd\` the estimate gave.
4. If the cost went up since, nothing runs and the new estimate is the answer: ask again.

Never set \`confirm: true\` on your own, never raise \`max_usd\` without asking, and never treat an earlier yes as consent for another call.

The files land in the project's Assets (\`assets/\`): copy what a composition uses into the draft with \`copy_from_assets\`.

Transcription: \`start_subtitles\` uses the workspace's saved method. When none is set it lists the choices (some cost money): ask the person, then call again with \`method\`. A saved paid method runs without an estimate, as in the app (the workspace budget still applies).

Videos: \`analyze_video\` is the exception to step 1. Without \`confirm\` it starts the analysis at once, on the workspace's Claude account, with a free transcription when one is ready. It always asks before a paid transcription, also when the workspace's saved method is a paid one: the analysis waits, and the answer lists the methods with their cost. Ask the person, then call it again with their method, and for a paid one \`confirm: true\` and the \`max_usd\` it gave. The question has no budget warning: \`get_budget\` says how much is left, and a transcription over the budget fails the analysis.

Free: \`list_voices\` (voice ids for \`tts\`), \`stock_search\` and \`stock_download\` (Pexels, Unsplash; keep the attribution), \`fonts_fetch\` (a Google Fonts family into Assets and the brand kit).

Long work (exports, renders, generations) waits a while; if it is not done the answer is \`{ job, done: false }\`: call \`wait_job\` to wait more.`;

export type GuideTopic = 'start' | 'contract' | 'schema' | 'review' | 'paid';
export const GUIDE_TOPICS = ['start', 'contract', 'schema', 'review', 'paid'] as const;

/** The schema's top level, without its definitions (section `root`). */
const ROOT_SECTION = 'root';

interface JsonSchema { $defs?: Record<string, unknown>; [k: string]: unknown }
let schemaCache: JsonSchema | null = null;
const schema = (): JsonSchema => (schemaCache ??= JSON.parse(compositionSchemaFile()) as JsonSchema);

/** The schema's sections: `root`, then each definition (`$defs`), in the schema's order. */
export function schemaSections(): string[] {
  return [ROOT_SECTION, ...Object.keys(schema().$defs ?? {})];
}

/** The schema topic with no section: how to read it, and the sections with their size. */
function schemaIndex(): string {
  const lines = schemaSections().map((s) => `- \`${s}\` (${schemaSection(s)!.length} characters)`);
  return [
    '# The JSON Schema of composition.json',
    '',
    'The schema is served by section so each answer stays small. Call `guide` with topic `schema` and one `section`:',
    '`root` is the top level (its `$ref`s point to `#/$defs/<section>`); every other section is one definition.',
    '',
    ...lines,
  ].join('\n');
}

/** One section of the schema as JSON, or null when there is none of that name. */
function schemaSection(section: string): string | null {
  const s = schema();
  if (section === ROOT_SECTION) {
    const { $defs: _defs, ...root } = s;
    return JSON.stringify(root, null, 2);
  }
  const def = s.$defs?.[section];
  return def === undefined ? null : JSON.stringify({ [`#/$defs/${section}`]: def }, null, 2);
}

/**
 * Guide topic `contract` (decision 2246): written for the person's Claude, who works in a draft through the tools, not in
 * the project's folder turn by turn. The composition's own rules are CONTEXT_MD's text: its composition section, up to
 * its brand section.
 */
/** The sentences of CONTEXT_MD's composition rules that speak of the server's agent, and what the connector says instead. */
export const CONTRACT_EDITS: ReadonlyArray<readonly [string, string]> = [
  ['The full JSON Schema is `.studio/composition.schema.json`.', 'The full JSON Schema is `guide` topic `schema` (by section).'],
  ['A version made in the editor names it in the next request, and an exact copy of its compositions is in `creatives/<slug>/work/editor/<format-id>/`.',
    'A version made in the editor is the latest like any other: your draft starts from it, and `read_version` shows earlier ones.'],
  ['`edit_subtitles` corrects their text;', '`get_subtitles` and `update_subtitles` correct their text;'],
  ['`add_subtitle_language` adds subtitles in another language (never `add_language`, which translates the video).',
    'Subtitles in another language, and translations of the video, are made in the app.'],
];
const COMPOSITION_RULES = CONTRACT_EDITS.reduce(
  (text, [from, to]) => text.replace(from, to),
  CONTEXT_MD.slice(CONTEXT_MD.indexOf('### The composition'), CONTEXT_MD.indexOf('## Brand and assets')).trimEnd(),
);
const CONTRACT = `# The composition contract

Motion Studio renders the final videos and images itself: you write **compositions**, never rendered media.

## In your draft
\`open_draft\` gives you one folder per main format of the creative:
\`\`\`
compositions/<format>/
  composition.json          the composition (schema motion-studio/composition@1)
  assets/...                every image, video, audio, font and SVG it uses (copies: never reference files outside the folder)
  layers/*.html             optional html layers
work/                       the creative's working folder: notes and sources, never rendered
\`\`\`
- Bring a file of the project's Assets into a composition with \`copy_from_assets\`; files from the person's computer arrive in Assets through \`upload_link\`.
- Formats that follow another one (linked formats) are not in the draft: Motion Studio fills them in from the one they follow. Do not create them.
- Each format is a dedicated **recomposition** (adapted layout, resized text, safe zones respected), never a crop of a master: width and height are the format's (\`list_formats\`).
- **Never render media and never install renderers** (Remotion, Playwright, Puppeteer, headless browsers, animation libraries). The services (\`generate_image\`, \`generate_video\`, \`tts\`, \`sound_effect\`, \`music\`, \`stock_search\`, \`fonts_fetch\`) prepare assets; the paid ones ask the person first.
- \`validate_draft\` runs the server's own checks: fix every problem it lists before \`save_draft\`. Advisory warnings (a layer that looks like it uses the network) do not block. \`preview_draft\` gives the person a link to watch it.

${COMPOSITION_RULES}

## Brand and assets
- \`get_brand\`: the brand kit (colors, fonts, logos, tone, dos and don'ts) and its guidelines. Brand rules take precedence over generic choices.
- \`list_assets\`: the project's Assets with description and tags, and the brand references. Use them before generating new ones; keep the attribution of stock files.`;

/** The text of a guide topic (`section`: the schema's, see schemaSections), or null for an unknown section. */
export function guideText(topic: GuideTopic, section?: string): string | null {
  switch (topic) {
    case 'start': return START;
    case 'contract': return CONTRACT;
    case 'schema': return section === undefined ? schemaIndex() : schemaSection(section);
    case 'review': return REVIEW;
    case 'paid': return PAID;
  }
}
