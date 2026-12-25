import { XMLParser } from 'fast-xml-parser';

/** The parts of an RSS 2.0, RSS 1.0 or Atom feed the bot posts. */

export interface FeedItem {
    id: string;
    title: string;
    link: string | null;
}

export interface Feed {
    title: string;
    items: FeedItem[];
}

type Node = Record<string, unknown>;

const parser = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false,
    parseAttributeValue: false,
    htmlEntities: true,
    isArray: (name) => name === 'item' || name === 'entry',
});

const node = (value: unknown): Node => (typeof value === 'object' && value !== null ? (value as Node) : {});

/** A tag's text, whether or not the tag also carries attributes. */
function text(value: unknown): string {
    if (typeof value === 'string') return value.trim();
    const inner = node(value)['#text'];
    return typeof inner === 'string' ? inner.trim() : '';
}

/** Only web links are posted: a feed must not make the channel offer `javascript:` or `file:` addresses. */
function webLink(value: string): string | null {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
    } catch {
        return null;
    }
}

/** Atom puts the address in `href`, sometimes several times with a `rel`. */
function atomLink(value: unknown): string {
    const links = (Array.isArray(value) ? value : [value]).map(node);
    const page = links.find((l) => !l['@_rel'] || l['@_rel'] === 'alternate') ?? links[0]!;
    return text(page['@_href']);
}

function item(entry: unknown, linkOf: (value: unknown) => string): FeedItem | null {
    const fields = node(entry);
    const link = linkOf(fields.link);
    const title = text(fields.title) || link;
    const id = text(fields.guid) || text(fields.id) || link || title;
    return id ? { id, title, link: webLink(link) } : null;
}

export function parseFeed(xml: string): Feed {
    const document = node(parser.parse(xml));
    const atom = node(document.feed);
    const rdf = node(document['rdf:RDF']);
    const channel = node(node(document.rss).channel ?? rdf.channel);
    const entries = (atom.entry ?? channel.item ?? rdf.item ?? []) as unknown[];
    if (!document.feed && !document.rss && !document['rdf:RDF']) throw new Error('not an RSS or Atom feed');
    const linkOf = document.feed ? atomLink : text;
    return {
        title: text(atom.title ?? channel.title),
        items: entries.map((entry) => item(entry, linkOf)).filter((found) => found !== null),
    };
}
