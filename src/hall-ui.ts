import { ButtonBuilder, ButtonStyle } from 'discord.js';
import { MAX_HALL_PROMPT, modelLabel, type HallReply, type HallUsage } from './hall.js';
import { brandedTitle, card, displayText } from './ui.js';

const PAGE_SIZE = 2_400;
const MAX_PAGES = 10;
export const HALL_FORGET_PREFIX = 'dvc:hall:v1:forget:';

export function hallForgetId(ownerId: string, privateReply: boolean): string {
  return HALL_FORGET_PREFIX + ownerId + ':' + (privateReply ? 'private' : 'public');
}

export function parseHallForget(customId: string): { ownerId: string; private: boolean } | undefined {
  const match = /^dvc:hall:v1:forget:(\d{17,20}):(public|private)$/.exec(customId);
  return match ? { ownerId: match[1]!, private: match[2] === 'private' } : undefined;
}

// Scan complete Markdown destinations (including balanced URL parentheses) and bare links.
// Splitting one in the middle can turn a citation into a link to the wrong address. A label stops at any '[', also
// an escaped one, so a run of brackets is scanned once; such a link is never a plain citation and is made inert.
function sourceLinks(text: string): { start: number; end: number }[] {
  const tokens = /\[(?:\\[^\r\n[]|[^[\]\\\r\n]){1,200}\]\(<?https?:\/\/|https?:\/\/[^\s<>]+/gi;
  const spans: { start: number; end: number }[] = [];
  for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
    if (!match[0].startsWith('[')) { spans.push({ start: match.index, end: tokens.lastIndex }); continue; }
    let depth = 1;
    let end = tokens.lastIndex;
    let angle = /\]\(<https?:\/\/$/i.test(match[0]);
    for (; end < text.length; end++) {
      const character = text[end]!;
      // Discord's destinations hold no whitespace, even in angle brackets; stopping there also keeps an unclosed
      // '<' from rescanning the rest of the line for every link after it.
      if (/\s/.test(character)) break;
      if (character === '\\') end++;
      else if (angle) { if (character === '>') angle = false; }
      else if (character === '(') depth++;
      else if (character === ')' && --depth === 0) break;
    }
    if (depth === 0) {
      spans.push({ start: match.index, end: end + 1 });
      tokens.lastIndex = end + 1;
    } else tokens.lastIndex = match.index + match[0].toLowerCase().lastIndexOf('http');
  }
  return spans;
}

// Very long citations cannot fit on a card. Render them as inert text without requiring file attachments or
// cutting a live link at an arbitrary boundary. This runs before code blocks are found, as it escapes backticks.
function inertLongLinks(text: string): string {
  for (const span of sourceLinks(text).filter(link => link.end - link.start > PAGE_SIZE - 48).reverse()) {
    text = text.slice(0, span.start) + displayText(text.slice(span.start, span.end), span.end - span.start) + text.slice(span.end);
  }
  return text;
}

// Offsets of a code block: its opening ```, the first and past-the-last character of its content, past its closing ```.
interface CodeBlock { start: number; content: number; contentEnd: number; end: number; language: string }

// Discord's code block rule: ``` opens a block that the first later ``` closes once the block holds some text.
const BLOCK = /```(?:([a-z0-9_+\-.#]+?)\n)?\n*([^\n][\s\S]*?)\n*```/diy;
// Where a block starts also depends on rules the bot can only approximate: an escape, a link, a URL, inline code,
// or a bold, italic, underline, strike, spoiler or link-label span running across the fence can hide a ```. So
// this fails closed: a block stays verbatim only if every reading finds it, and the rest is rewritten like prose,
// which at worst shows a marker inside code. Readings: any ``` opens a block; only a ``` after nothing but
// indentation does (after '>' or a list marker Discord keeps it to that quote line or item); the hiding rules
// go first, without emphasis, and with emphasis both with and without a word-boundary rule for '_' and '*'.
const HIDERS = /\\[^\da-z\s]|\[[^[\]\n]*\]\([^()\s]*\)|https?:\/\/[^\s<]+|(?<fence>```)|(?<run>`+)[\s\S]*?[^`]\k<run>(?!`)/.source;
const SPANS = /\[(?:\[[^[\]]*\]|[^[\]])*\]\(|\*\*(?:\\[\s\S]|[^\\])+?\*\*(?!\*)|__(?:\\[\s\S]|[^\\])+?__(?!_)|~~[\s\S]+?~~|\|\|[\s\S]+?\|\|/.source;
// Only single '_' and '*' get the word-boundary variant: '__' pairs must still be taken whole, or every '_' of a
// long 'a__a__…' run would rescan it.
const emphasis = (edge: string) => [/_(?:__|\\[\s\S]|[^\\_])+?_\b/,
  /\*(?=\S)(?:\*\*|\\[\s\S]|\s+(?:\\[\s\S]|[^\s*\\]|\*\*)|[^\s*\\])+?\*(?!\*)/].map(span => edge + span.source).join('|');
const READINGS = [
  /(?<fence>```)/g,
  /^[ \t]*(?<fence>```)/gm,
  new RegExp(HIDERS, 'gi'),
  new RegExp(`${HIDERS}|${SPANS}|${emphasis('(?<![a-z\\d])')}`, 'gi'),
  new RegExp(`${HIDERS}|${SPANS}|${emphasis('')}`, 'gi'),
];
// A list item runs until a blank line followed by unindented text, and a line with a new marker splits it. A block
// inside a list that holds either would be cut apart by Discord, so it is not kept verbatim.
const LIST_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/gm;
const LIST_END = /\n\n+(?![ \t]|[-*+][ \t]|\d{1,9}[.)][ \t])/g;
const ITEM_BREAK = /\n[ \t]*\n(?![ \t])|\n[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/;

function codeBlocks(text: string): CodeBlock[] {
  const [all, ...others] = READINGS.map(reading => {
    const blocks = new Map<string, CodeBlock>();
    reading.lastIndex = 0;
    for (let match = reading.exec(text); match; match = reading.exec(text)) {
      if (!match.groups?.fence) continue;
      const start = match.index + match[0].length - 3;
      BLOCK.lastIndex = start;
      const block = BLOCK.exec(text);
      if (!block) { reading.lastIndex = start + 1; continue; }
      const [content, contentEnd] = block.indices![2]!;
      // The language reopens the block on each continuation card, so a long one is cut short.
      blocks.set(`${start}:${BLOCK.lastIndex}`, { start, content, contentEnd, end: BLOCK.lastIndex,
        language: (block[1] ?? '').slice(0, 32) });
      reading.lastIndex = BLOCK.lastIndex;
    }
    return blocks;
  });
  // Blocks come in text order, so the last item and the last list end before each one are tracked as it goes.
  const items = [...text.matchAll(LIST_ITEM)].map(match => match.index);
  const ends = [...text.matchAll(LIST_END)].map(match => match.index + match[0].length);
  let item = -1, end = -1, nextItem = 0, nextEnd = 0;
  return [...all!].filter(([key]) => others.every(blocks => blocks.has(key))).map(([, block]) => block).filter(block => {
    const line = text.lastIndexOf('\n', block.start) + 1;
    while ((items[nextItem] ?? line) < line) item = items[nextItem++]!;
    while ((ends[nextEnd] ?? line + 1) <= line) end = ends[nextEnd++]!;
    return item <= end || !ITEM_BREAK.test(text.slice(block.start, block.end));
  });
}

// Code blocks are shown verbatim, so only the text around them is rewritten. The blocks are returned at their
// new offsets, so answerPages() splits along exactly the blocks that were left alone.
function outsideFences(text: string, rewrite: (plain: string) => string): { text: string; blocks: CodeBlock[] } {
  // A reply that stops inside a code block (Hall's reply limit) keeps the rest as code instead of Markdown.
  const closed = `${text}\n\`\`\``;
  let blocks = codeBlocks(closed);
  if (blocks.at(-1)?.end === closed.length) text = closed;
  else blocks = codeBlocks(text);
  // Each block is a NUL while the rest is rewritten, so the rules still see where its lines start and end.
  const parts = rewrite([0, ...blocks.map(block => block.end)].map((from, index) => text.slice(from, blocks[index]?.start))
    .join('\0')).split('\0');
  let output = parts[0]!;
  const moved = blocks.map((block, index) => {
    const shift = output.length - block.start;
    output += text.slice(block.start, block.end) + parts[index + 1]!;
    return { ...block, start: block.start + shift, content: block.content + shift,
      contentEnd: block.contentEnd + shift, end: block.end + shift };
  });
  return { text: output, blocks: moved };
}

// A heading or subtext marker also counts after quotes, bullets and numbers, in any mix ('> - # x'): Discord parses
// a quote's or an item's content again. Each marker takes its own trailing blanks, so the repetition never
// backtracks, and a title ends on a non-blank so it cannot overlap the trailing blanks (both stay linear).
const LINE_LEAD = String.raw`^([ \t]*(?:(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))[ \t]*)*)`;
const SUBTEXT = new RegExp(`${LINE_LEAD}-#`, 'gm');
const HEADING = new RegExp(String.raw`${LINE_LEAD}#{1,3}[ \t]+(\S(?:.*\S)?)[ \t]*$`, 'gm');
const PAGE_START = new RegExp(`${LINE_LEAD}(-?#)`);

function answerPages(text: string, blocks: readonly CodeBlock[], firstSize: number): string[] {
  const links = sourceLinks(text);
  const inside = (at: number) => blocks.find(block => block.start < at && at < block.end);
  const pages: string[] = [];
  let offset = 0;
  while (offset < text.length && pages.length < MAX_PAGES) {
    const open = inside(offset);
    const prefix = open ? `\`\`\`${open.language}\n` : '';
    const limit = (pages.length ? PAGE_SIZE : firstSize) - prefix.length - 5;
    let end = Math.min(offset + limit, text.length);
    if (end < text.length) {
      const newline = text.lastIndexOf('\n', end - 1);
      if (newline > offset + limit / 2) end = newline + 1;
      else {
        const space = text.lastIndexOf(' ', end - 1);
        if (space > offset + limit * 0.85) end = space + 1;
      }
      const crossing = links.find(link => link.start < end && end < link.end);
      if (crossing) {
        if (crossing.start === offset) {
          pages.push('The answer continues on the next card.');
          continue;
        }
        end = crossing.start;
      }
      if (/[\uDC00-\uDFFF]/.test(text[end] ?? '')) end--;
      // Keep escape pairs together if a link had to be rendered literally.
      const slashes = /\\+$/.exec(text.slice(offset, end))?.[0].length ?? 0;
      if (slashes % 2) end--;
      // An opening fence stays with its content. When only the closing fence would be left for the next card,
      // the block ends on this card instead: reopened with nothing in it, Discord would pair the wrong fences.
      const block = inside(end);
      if (block && end <= block.content && block.start > offset) end = block.start;
      else if (block && end > block.contentEnd) end = block.contentEnd;
    }
    // Discord reads each card on its own, so a delimiter whose partner stayed on the previous card (a mid-line
    // fence, inline code or bold cut in two) can pair with a fence on this one. A kept block that this card's own
    // reading does not confirm starts the next card instead, where nothing comes before it.
    for (;;) {
      const block = inside(end);
      const part = text.slice(offset, end);
      // Each card starts a new line, so text split mid-line must not turn into a heading or subtext there.
      const page = prefix + (open || !offset || text[offset - 1] === '\n' ? part : part.replace(PAGE_START, '$1\\$2'))
        + (block ? '\n```' : '');
      const shift = page.length - (block ? 4 : 0) - end;
      const found = new Set(codeBlocks(page).map(local => `${local.start}:${local.end}`));
      const lost = blocks.find(kept => kept.start > offset && kept.start < end
        && !found.has(`${kept.start + shift}:${kept === block ? page.length : kept.end + shift}`));
      if (lost) { end = lost.start; continue; }
      pages.push(page);
      offset = block && end === block.contentEnd ? block.end : end;
      break;
    }
  }
  if (offset < text.length) pages.push('This reply reached the Discord display limit. Ask a follow-up for the rest.');
  return pages;
}

const shortCount = (n: number) => n < 1_000 ? String(n) : n < 999_500 ? `${(n / 1_000).toFixed(n < 9_950 ? 1 : 0)}k` : `${(n / 1_000_000).toFixed(1)}M`;

// Same compact format as the Hall website: "1.2k in · 340 out · ~$0.00029".
export function usageText(usage: HallUsage): string {
  const cost = usage.costUsd;
  const price = cost === null ? '' : cost === 0 ? ' · ~$0' : cost < 0.0001 ? ' · <$0.0001'
    : ` · ~$${cost < 0.01 ? cost.toPrecision(2) : cost.toFixed(3)}`;
  return `${shortCount(usage.inputTokens)} in · ${shortCount(usage.outputTokens)} out${price}`;
}

const escapeHost = (host: string) => host.replace(/[^\w.-]|_/g, '\\$&');

// Discord shows only a masked link's label. When the label does not already name the destination's host,
// the host is added after the link so a citation cannot pose as a different site. Citations stay clickable.
// Only plain links stay live. Discord also accepts titles, spaces, escapes and nested brackets; rather than mirror
// that grammar, every '[' before any other masked link is escaped, so its address shows as a bare URL.
function showLinkHosts(text: string): string {
  const spans = sourceLinks(text);
  const links = new Map<number, { end: number; host: string; label: string | undefined }>();
  for (const span of spans) {
    const source = text.slice(span.start, span.end);
    // A ``` inside a live link would hide a fence from Discord but not from codeBlocks().
    const link = /^\[((?:\\[^\n[]|[^\\[\]\n])*)\]\((?:<([^\s\\<>]+)>|([^\s\\<>]+))\)$/.exec(source);
    if (!link || source.includes('```')) continue;
    let host: string;
    try { host = new URL(link[2] ?? link[3]!).hostname.replace(/^www\./, ''); } catch { continue; }
    const label = link[1]!.replace(/\\(.)/g, '$1').trim().toLowerCase()
      .replace(/^<?https?:\/\//, '').replace(/^www\./, '').split(/[/?#\s>]/)[0];
    links.set(span.start + link[1]!.length + 1, { end: span.end, host, label });
  }
  const junctions = [...text.matchAll(/\]\(\s*<?https?(?:\\?[:/]){3}/gi)].map(match => match.index).filter(at => !links.has(at));
  const inert = junctions.at(-1) ?? -1;
  for (const [junction, link] of [...links].reverse()) {
    if (junction > inert && link.label !== link.host) text = `${text.slice(0, link.end)} (${escapeHost(link.host)})${text.slice(link.end)}`;
  }
  // A bare URL keeps its brackets, as an escape would change the address, unless a masked link sits in it: Discord
  // can end the URL early (at inline code, a spoiler, bold or a closing parenthesis) and show that link live.
  // Spans, junctions and brackets all come in text order, so one cursor each keeps this linear.
  let junction = 0, url = 0;
  const urls = spans.filter(span => {
    while ((junctions[junction] ?? Infinity) < span.start) junction++;
    return text[span.start] !== '[' && !((junctions[junction] ?? Infinity) < span.end);
  });
  return inert < 0 ? text : text.slice(0, inert).replace(/(?<!\\)((?:\\\\)*)\[/g, (match, run: string, at: number) => {
    while ((urls[url]?.end ?? Infinity) <= at + run.length) url++;
    return (urls[url]?.start ?? Infinity) <= at + run.length ? match : `${run}\\[`;
  }) + text.slice(inert);
}

// Hall follows the member's prompt and web content, so an answer must not be able to pass for the bot itself:
// no live invites, no headings or subtext (the bot's own footer is subtext), no masked link without its host.
// A heading becomes bold unless that would wrap a code block or other bold text; a title ending in an odd run
// of backslashes gets one more, or the last one would escape the closing '*'.
function neutraliseAnswer(text: string): string {
  return showLinkHosts(text
    .replace(/\b(https?:\/\/)?((?:www\.)?discord(?:app)?)\.(gg|com\/invite)\b/gi,
      (_match, scheme: string | undefined, name: string, path: string) =>
        `${scheme ? scheme.replace(':', ':\u200b') : ''}${name}\u200b.${path}`)
    .replace(SUBTEXT, '$1\\-#')
    .replace(HEADING, (_match, lead: string, title: string) => lead + (/\*\*|\0/.test(title) ? title
      : `**${title}${/(?<!\\)(?:\\\\)*\\$/.test(title) ? '\\' : ''}**`)));
}

export function hallCards(prompt: string, answer: HallReply, emoji: string, ownerId: string, privateReply: boolean) {
  const question = displayText(prompt, MAX_HALL_PROMPT);
  // NUL goes with the direction marks: outsideFences() uses it to stand in for code blocks.
  const { text, blocks } = outsideFences(inertLongLinks(answer.reply.trim()
    .replace(/[\0\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/<(?=@[!&]?\d|#\d|a?:[\w]+:\d|t:-?\d|\/[^:\n]+:\d)/g, '‹')
    .replace(/(^|\s)@(everyone|here)\b/g, '$1@\u200b$2')), neutraliseAnswer);
  const body = (text || 'No displayable text was returned.')
    + (answer.truncated ? '\n\n*Hall reached its reply limit. Ask a follow-up to continue.*' : '');
  const pages = answerPages(body, blocks, PAGE_SIZE - question.length);
  // Hall only moderates when its optional classifier is on, so "checked" is not shown as a guarantee.
  const status = ['hallAI', modelLabel(answer.model), answer.usage && usageText(answer.usage),
    answer.webSearch && 'Web search used', answer.contextFresh && 'Fresh context',
    answer.safety === 'redirected' && 'Withheld by safety filter', answer.safety === 'support' && 'Support'].filter(Boolean).join(' • ');
  return pages.map((page, index) => card(brandedTitle(index ? 'hallAI · continued' : 'hallAI', emoji), '', [
    ...(index ? [] : [{ name: 'Your question', value: question }]),
    { name: index ? 'Answer continued' : 'Answer', value: page },
  ], { footer: status + (pages.length > 1 ? ` • ${index + 1}/${pages.length}` : ''),
    buttons: [new ButtonBuilder().setCustomId(hallForgetId(ownerId, privateReply)).setLabel('Forget').setStyle(ButtonStyle.Secondary)],
  }));
}
