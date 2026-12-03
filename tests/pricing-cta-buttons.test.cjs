'use strict';
// The /pricing cards once mixed two kinds of call to action: a real
// .btn-primary button on some cards, and an underlined text link on the rest.
// Both linked to the same kind of destination, so the page looked finished,
// but the text links had no button shape, no arrow and no bottom-pinned
// position. They were converted, and the same thing can quietly come back the
// next time a card is added or a link is edited.
//
// This test pins the contract for the static /pricing page:
//   1. every anchor inside a pricing card is the shared btn-primary button,
//      never an underlined text link,
//   2. every one of those buttons sits in the .pricing-cta wrapper that pins it
//      to the bottom of the card, and
//   3. every one of them carries the same trailing arrow icon, so a new card
//      cannot ship a button that is one icon short of the others.
// The test also proves it is not dead: it fails if the page stops having card
// CTAs at all.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PRICING = path.join(ROOT, 'site', 'pricing.html');
const html = fs.readFileSync(PRICING, 'utf8');

// The one class a pricing card CTA is allowed to use. Its shared 12px shape
// comes from the canonical button rule in typography-consistency.css.
const BUTTON_CLASS = 'btn-primary';
const ARROW_CLASS = 'lucide-arrow-right';

// Underline utilities are how a text link gives itself away. A CTA that carries
// any of them is a text link wearing a card, which is what regressed before.
const UNDERLINE_TOKEN = /(?:^|:)(?:underline|overline|line-through)$|^(?:underline-offset|decoration-.+)$/;

function classAttribute(tag) {
  const match = tag.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
}

function classTokens(tag) {
  return classAttribute(tag).split(/\s+/).filter(Boolean);
}

function titleOf(card) {
  const match = card.match(/<h3\b[^>]*>([\s\S]*?)<\/h3>/i);
  return match ? match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '(untitled card)';
}

const cards = [...html.matchAll(/<article\b[\s\S]*?<\/article>/gi)].map((match, index) => {
  const markup = match[0];
  const anchors = [...markup.matchAll(/<a\b[\s\S]*?<\/a>/gi)].map(anchor => {
    const tag = anchor[0].slice(0, anchor[0].indexOf('>') + 1);
    return {
      tag,
      markup: anchor[0],
      href: (tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)?.slice(1).find(Boolean)) || '',
      tokens: classTokens(tag)
    };
  });
  // Anchors that sit inside a .pricing-cta wrapper: the bottom-pinned slot.
  const pinned = [...markup.matchAll(/<div\b[^>]*class\s*=\s*"[^"]*\bpricing-cta\b[^"]*"[^>]*>([\s\S]*?)<\/div>/gi)]
    .flatMap(wrapper => [...wrapper[1].matchAll(/<a\b[\s\S]*?<\/a>/gi)].map(anchor => anchor[0]));
  return { index, title: titleOf(markup), markup, anchors, pinned };
});

const cardsWithCta = cards.filter(card => card.anchors.length > 0);

test('/pricing still has card CTAs, so this test is not checking a dead page', () => {
  assert.ok(cards.length > 0, 'no <article> cards found in site/pricing.html');
  assert.ok(cardsWithCta.length > 0, 'no pricing card has a CTA any more; update this test instead of leaving it green on nothing');
});

test('every CTA anchor inside a /pricing card is a btn-primary button', () => {
  const problems = [];
  for (const card of cards) {
    for (const anchor of card.anchors) {
      const label = anchor.markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (!anchor.tokens.includes(BUTTON_CLASS)) {
        problems.push(
          `card "${card.title}": CTA "${label}" (${anchor.href}) is missing .${BUTTON_CLASS}; classes were "${anchor.tokens.join(' ') || '(none)'}"`
        );
      }
    }
  }
  assert.deepEqual(problems, [],
    'every call to action inside a pricing card must be the shared btn-primary button');
});

test('no CTA anchor inside a /pricing card is an underlined text link', () => {
  const problems = [];
  for (const card of cards) {
    for (const anchor of card.anchors) {
      const underlined = anchor.tokens.filter(token => UNDERLINE_TOKEN.test(token));
      const inlineStyle = /style\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(anchor.tag)?.slice(1).find(Boolean) || '';
      if (underlined.length) {
        problems.push(`card "${card.title}": CTA still carries ${underlined.map(t => `.${t}`).join(', ')}`);
      }
      if (/text-decoration/i.test(inlineStyle)) {
        problems.push(`card "${card.title}": CTA sets text-decoration inline (${inlineStyle.trim()})`);
      }
    }
  }
  assert.deepEqual(problems, [],
    'pricing card CTAs must be buttons, not underlined text links');
});

test('every /pricing card CTA sits in the .pricing-cta wrapper', () => {
  const problems = [];
  for (const card of cards) {
    for (const anchor of card.anchors) {
      if (!card.pinned.includes(anchor.markup)) {
        const label = anchor.markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        problems.push(`card "${card.title}": CTA "${label}" is outside .pricing-cta, so it cannot pin to the card bottom`);
      }
    }
  }
  const pinnedAnchors = cards.reduce((total, card) => total + card.pinned.length, 0);
  const allAnchors = cards.reduce((total, card) => total + card.anchors.length, 0);
  assert.equal(pinnedAnchors, allAnchors, 'a .pricing-cta wrapper holds something other than the card CTA');
  assert.deepEqual(problems, [], 'wrap every card CTA in the .pricing-cta bottom-pinning wrapper');
});

test('every /pricing card CTA carries the shared trailing arrow icon', () => {
  const problems = [];
  for (const card of cardsWithCta) {
    for (const anchor of card.anchors) {
      const label = anchor.markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (!anchor.tokens.includes(BUTTON_CLASS)) continue;
      if (!anchor.markup.includes(ARROW_CLASS)) {
        problems.push(`card "${card.title}": CTA "${label}" has no .${ARROW_CLASS} icon`);
        continue;
      }
      const svg = anchor.markup.match(new RegExp(`<svg\\b[^>]*class\\s*=\\s*"[^"]*\\b${ARROW_CLASS}\\b[^"]*"[^>]*>`, 'i'))?.[0] || '';
      if (!/\bsize-4\b/.test(svg) || !/\bshrink-0\b/.test(svg)) {
        problems.push(`card "${card.title}": CTA "${label}" arrow must keep the shared size-4 shrink-0 classes`);
      }
    }
  }
  assert.deepEqual(problems, [],
    'every pricing card CTA must end with the same arrow icon as the rest');
});
