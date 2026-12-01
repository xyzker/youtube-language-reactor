export const CONTRACTION_MAP = {
  "ain't": 'am not / is not',
  "aren't": 'are not',
  "can't": 'cannot',
  "couldn't": 'could not',
  "didn't": 'did not',
  "doesn't": 'does not',
  "don't": 'do not',
  "hadn't": 'had not',
  "hasn't": 'has not',
  "haven't": 'have not',
  "he'd": 'he would / he had',
  "he'll": 'he will',
  "he's": 'he is / he has',
  "i'd": 'I would / I had',
  "i'll": 'I will',
  "i'm": 'I am',
  "i've": 'I have',
  "isn't": 'is not',
  "it'd": 'it would',
  "it'll": 'it will',
  "it's": 'it is / it has',
  "let's": 'let us',
  "mightn't": 'might not',
  "mustn't": 'must not',
  "shan't": 'shall not',
  "she'd": 'she would / she had',
  "she'll": 'she will',
  "she's": 'she is / she has',
  "shouldn't": 'should not',
  "that's": 'that is / that has',
  "there's": 'there is / there has',
  "they'd": 'they would / they had',
  "they'll": 'they will',
  "they're": 'they are',
  "they've": 'they have',
  "wasn't": 'was not',
  "we'd": 'we would / we had',
  "we'll": 'we will',
  "we're": 'we are',
  "we've": 'we have',
  "weren't": 'were not',
  "what's": 'what is / what has',
  "where's": 'where is',
  "who's": 'who is / who has',
  "won't": 'will not',
  "wouldn't": 'would not',
  "you'd": 'you would / you had',
  "you'll": 'you will',
  "you're": 'you are',
  "you've": 'you have'
};

export const IRREGULAR_LEMMAS = {
  am: 'be',
  is: 'be',
  are: 'be',
  was: 'be',
  were: 'be',
  been: 'be',
  being: 'be',
  has: 'have',
  had: 'have',
  having: 'have',
  does: 'do',
  did: 'do',
  done: 'do',
  doing: 'do',
  goes: 'go',
  went: 'go',
  gone: 'go',
  going: 'go',
  says: 'say',
  said: 'say',
  saw: 'see',
  seen: 'see',
  came: 'come',
  coming: 'come',
  took: 'take',
  taken: 'take',
  taking: 'take',
  made: 'make',
  making: 'make',
  knew: 'know',
  known: 'know',
  thought: 'think',
  got: 'get',
  gotten: 'get',
  getting: 'get',
  gave: 'give',
  given: 'give',
  giving: 'give',
  found: 'find',
  told: 'tell',
  felt: 'feel',
  became: 'become',
  becoming: 'become',
  left: 'leave',
  leaving: 'leave',
  brought: 'bring',
  began: 'begin',
  begun: 'begin',
  beginning: 'begin',
  kept: 'keep',
  held: 'hold',
  wrote: 'write',
  written: 'write',
  writing: 'write',
  stood: 'stand',
  heard: 'hear',
  meant: 'mean',
  met: 'meet',
  ran: 'run',
  running: 'run',
  paid: 'pay',
  sat: 'sit',
  sitting: 'sit',
  spoke: 'speak',
  spoken: 'speak',
  led: 'lead',
  grew: 'grow',
  grown: 'grow',
  lost: 'lose',
  losing: 'lose',
  fell: 'fall',
  fallen: 'fall',
  sent: 'send',
  built: 'build',
  understood: 'understand',
  drew: 'draw',
  drawn: 'draw',
  broke: 'break',
  broken: 'break',
  spent: 'spend',
  rose: 'rise',
  risen: 'rise',
  drove: 'drive',
  driven: 'drive',
  driving: 'drive',
  bought: 'buy',
  wore: 'wear',
  worn: 'wear',
  chose: 'choose',
  chosen: 'choose',
  ate: 'eat',
  eaten: 'eat',
  drank: 'drink',
  drunk: 'drink',
  slept: 'sleep',
  caught: 'catch',
  taught: 'teach',
  fought: 'fight',
  forgot: 'forget',
  forgotten: 'forget',
  forgave: 'forgive',
  forgiven: 'forgive',
  hidden: 'hide',
  hid: 'hide',
  swam: 'swim',
  swum: 'swim',
  flew: 'fly',
  flown: 'fly',
  threw: 'throw',
  thrown: 'throw',
  sang: 'sing',
  sung: 'sing',
  rang: 'ring',
  rung: 'ring',
  shook: 'shake',
  shaken: 'shake',
  stole: 'steal',
  stolen: 'steal',
  woke: 'wake',
  woken: 'wake',
  better: 'good',
  best: 'good',
  worse: 'bad',
  worst: 'bad',
  more: 'much',
  most: 'much',
  less: 'little',
  least: 'little',
  further: 'far',
  furthest: 'far',
  farther: 'far',
  farthest: 'far',
  children: 'child',
  men: 'man',
  women: 'woman',
  people: 'person',
  mice: 'mouse',
  feet: 'foot',
  teeth: 'tooth',
  geese: 'goose'
};

export function getWordCandidates(rawWord) {
  const clean = String(rawWord || '')
    .replace(/’/g, "'")
    .trim()
    .toLowerCase();
  if (!clean) return [];

  const candidates = [];
  const add = (w) => {
    if (w && w.length >= 1 && !candidates.includes(w)) {
      candidates.push(w);
    }
  };

  add(clean);

  if (IRREGULAR_LEMMAS[clean]) {
    add(IRREGULAR_LEMMAS[clean]);
  }

  // Contraction root extraction
  if (clean.includes("'")) {
    if (clean.endsWith("n't")) {
      const stem = clean.slice(0, -3);
      if (clean === "can't") add('can');
      else if (clean === "won't") add('will');
      else if (clean === "shan't") add('shall');
      else add(stem);
    } else if (clean.endsWith("'s")) {
      add(clean.slice(0, -2));
    } else if (clean.endsWith("'re") || clean.endsWith("'ve") || clean.endsWith("'ll")) {
      add(clean.slice(0, -3));
    } else if (clean.endsWith("'d") || clean.endsWith("'m")) {
      add(clean.slice(0, -2));
    }
  }

  // Inflections
  if (clean.length > 4 && clean.endsWith('ies')) {
    add(clean.slice(0, -3) + 'y');
  }
  if (clean.length > 4 && clean.endsWith('ves')) {
    add(clean.slice(0, -3) + 'f');
    add(clean.slice(0, -3) + 'fe');
  }
  if (clean.length > 3 && clean.endsWith('es')) {
    add(clean.slice(0, -2));
    add(clean.slice(0, -1));
  }
  if (clean.length > 2 && clean.endsWith('s') && !clean.endsWith('ss') && !clean.endsWith('us') && !clean.endsWith('is')) {
    add(clean.slice(0, -1));
  }

  if (clean.length > 4 && clean.endsWith('ied')) {
    add(clean.slice(0, -3) + 'y');
  }
  if (clean.length > 3 && clean.endsWith('ed')) {
    const stem = clean.slice(0, -2);
    add(stem);
    add(stem + 'e');
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      add(stem.slice(0, -1));
    }
  }

  if (clean.length > 4 && clean.endsWith('ing')) {
    const stem = clean.slice(0, -3);
    if (stem.endsWith('y')) {
      add(stem.slice(0, -1) + 'ie');
    }
    add(stem);
    add(stem + 'e');
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      add(stem.slice(0, -1));
    }
  }

  if (clean.length > 4 && clean.endsWith('ier')) {
    add(clean.slice(0, -3) + 'y');
  }
  if (clean.length > 3 && clean.endsWith('er')) {
    const stem = clean.slice(0, -2);
    add(stem);
    add(stem + 'e');
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      add(stem.slice(0, -1));
    }
  }
  if (clean.length > 5 && clean.endsWith('iest')) {
    add(clean.slice(0, -4) + 'y');
  }
  if (clean.length > 4 && clean.endsWith('est')) {
    const stem = clean.slice(0, -3);
    add(stem);
    add(stem + 'e');
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      add(stem.slice(0, -1));
    }
  }
  if (clean.length > 4 && clean.endsWith('ily')) {
    add(clean.slice(0, -3) + 'y');
  }
  if (clean.length > 3 && clean.endsWith('ly')) {
    add(clean.slice(0, -2));
    add(clean.slice(0, -2) + 'e');
  }

  return candidates;
}
