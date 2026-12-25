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
// Splitting one in the middle can turn a citation into a link to the wrong address.
function sourceLinks(text: string): { start: number; end: number }[] {
  const tokens = /\[(?:\\[^\r\n]|[^\]\\\r\n]){1,200}\]\(<?https?:\/\/|https?:\/\/[^\s<>]+/gi;
  const spans: { start: number; end: number }[] = [];
  for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
    if (!match[0].startsWith('[')) { spans.push({ start: match.index, end: tokens.lastIndex }); continue; }
    let depth = 1;
    let end = tokens.lastIndex;
    let angle = /\]\(<https?:\/\/$/i.test(match[0]);
    for (; end < text.length; end++) {
      const character = text[end]!;
      if (/[\r\n]/.test(character) || (!angle && /\s/.test(character))) break;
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

function answerPages(text: string, firstSize: number): string[] {
  // Very long citations cannot fit on a card. Render them as inert text without
  // requiring file attachments or cutting a live link at an arbitrary boundary.
  for (const span of sourceLinks(text).filter(link => link.end - link.start > PAGE_SIZE - 48).reverse()) {
    const literal = displayText(text.slice(span.start, span.end), span.end - span.start);
    text = text.slice(0, span.start) + literal + text.slice(span.end);
  }
  const links = sourceLinks(text);
  const pages: string[] = [];
  let offset = 0;
  let fence: string | null = null;
  while (offset < text.length && pages.length < MAX_PAGES) {
    const prefix = fence === null ? '' : `\`\`\`${fence}\n`;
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
    }
    const part = text.slice(offset, end);
    for (const match of part.matchAll(/^```([^\r\n`]*)/gm)) {
      if (match.index === 0 && offset && text[offset - 1] !== '\n') continue;
      const language = match[1]?.trim() ?? '';
      fence = fence !== null ? null : /^[\w#+.-]{0,32}$/.test(language) ? language : 'text';
    }
    pages.push(prefix + part + (fence === null ? '' : '\n```'));
    offset = end;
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

// Code blocks are shown verbatim, so only the text outside ``` fences is rewritten. Fences are recognised
// the way answerPages() recognises them: by a line that starts with three backticks.
function outsideFences(text: string, rewrite: (plain: string) => string): string {
  const output: string[] = [];
  let plain: string[] = [];
  let fenced = false;
  const flush = () => { if (plain.length) output.push(rewrite(plain.join('\n'))); plain = []; };
  for (const line of text.split('\n')) {
    const fence = line.startsWith('```');
    if (!fenced && !fence) { plain.push(line); continue; }
    if (!fenced) flush();
    output.push(line);
    if (fence) fenced = !fenced;
  }
  flush();
  return output.join('\n');
}

const escapeHost = (host: string) => host.replace(/[^\w.-]|_/g, '\\$&');

// Discord shows only a masked link's label. When the label does not already name the destination's host,
// the host is added after the link so a citation cannot pose as a different site. Citations stay clickable.
function showLinkHosts(text: string): string {
  for (const span of sourceLinks(text).reverse()) {
    const link = /^\[((?:\\.|[^\]\\])*)\]\(<?(.*?)>?\)$/s.exec(text.slice(span.start, span.end));
    if (!link) continue;
    let host: string;
    try { host = new URL(link[2]!).hostname.replace(/^www\./, ''); } catch { continue; }
    const label = link[1]!.replace(/\\(.)/g, '$1').trim().toLowerCase()
      .replace(/^<?https?:\/\//, '').replace(/^www\./, '').split(/[/?#\s>]/)[0];
    if (!host || label === host) continue;
    text = `${text.slice(0, span.end)} (${escapeHost(host)})${text.slice(span.end)}`;
  }
  return text;
}

// Hall follows the member's prompt and web content, so an answer must not be able to pass for the bot itself:
// no live invites, no headings or subtext (the bot's own footer is subtext), no masked link without its host.
function neutraliseAnswer(text: string): string {
  return showLinkHosts(text
    .replace(/\b(https?:\/\/)?((?:www\.)?discord(?:app)?)\.(gg|com\/invite)\b/gi,
      (_match, scheme: string | undefined, name: string, path: string) =>
        `${scheme ? scheme.replace(':', ':\u200b') : ''}${name}\u200b.${path}`)
    .replace(/^([ \t]*(?:>{1,3}[ \t]*)?)-#/gm, '$1\\-#')
    .replace(/^([ \t]*(?:>{1,3}[ \t]*|[-*+][ \t]+|\d{1,9}[.)][ \t]+)?)#{1,3}[ \t]+(\S.*?)[ \t]*$/gm,
      (_match, lead: string, title: string) => lead + (title.includes('**') ? title : `**${title}**`)));
}

export function hallCards(prompt: string, answer: HallReply, emoji: string, ownerId: string, privateReply: boolean) {
  const question = displayText(prompt, MAX_HALL_PROMPT);
  const reply = outsideFences(answer.reply.trim()
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/<(?=@[!&]?\d|#\d|a?:[\w]+:\d|t:-?\d|\/[^:\n]+:\d)/g, '‹')
    .replace(/(^|\s)@(everyone|here)\b/g, '$1@\u200b$2'), neutraliseAnswer) || 'No displayable text was returned.';
  const body = reply + (answer.truncated ? '\n\n*Hall reached its reply limit. Ask a follow-up to continue.*' : '');
  const pages = answerPages(body, PAGE_SIZE - question.length);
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
