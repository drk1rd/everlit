import crypto from 'node:crypto';

const adjectives = [
  'amber',
  'bold',
  'brave',
  'brisk',
  'calm',
  'clever',
  'cosmic',
  'crisp',
  'eager',
  'fair',
  'fleet',
  'gentle',
  'glad',
  'golden',
  'keen',
  'kind',
  'lively',
  'lucid',
  'merry',
  'nimble',
  'noble',
  'proud',
  'quick',
  'quiet',
  'rapid',
  'ready',
  'sharp',
  'shy',
  'sleek',
  'smart',
  'snug',
  'solid',
  'steady',
  'stout',
  'sunny',
  'swift',
  'tidy',
  'vivid',
  'warm',
  'wise',
];
const nouns = [
  'otter',
  'heron',
  'lynx',
  'falcon',
  'badger',
  'beaver',
  'cedar',
  'comet',
  'coral',
  'crane',
  'ember',
  'fern',
  'finch',
  'fox',
  'gecko',
  'harbor',
  'hawk',
  'ibis',
  'kestrel',
  'koala',
  'lark',
  'maple',
  'marten',
  'meadow',
  'moth',
  'newt',
  'orca',
  'owl',
  'panda',
  'pine',
  'quail',
  'raven',
  'river',
  'robin',
  'sparrow',
  'spruce',
  'stork',
  'tern',
  'wren',
  'yak',
];

/** adjective-noun-NN, e.g. brave-otter-07. */
export function randomSessionName(): string {
  const b = crypto.randomBytes(3);
  return `${adjectives[b[0]! % adjectives.length]}-${nouns[b[1]! % nouns.length]}-${String(b[2]! % 100).padStart(2, '0')}`;
}

/** A name not in `taken` (tries random names, then adds a suffix). */
export function uniqueSessionName(taken: (name: string) => boolean): string {
  for (let i = 0; i < 50; i++) {
    const n = randomSessionName();
    if (!taken(n)) return n;
  }
  let n = randomSessionName();
  for (let i = 2; taken(n); i++) n = `${randomSessionName()}-${i}`;
  return n;
}
