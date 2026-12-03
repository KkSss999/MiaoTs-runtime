import { randomInt } from 'node:crypto';

/** Names for independent temporary identities. The caller owns reservation and persistence. */
export const TEMPORARY_AGENT_NAMES = [
  'Kobe',
  'James',
  'Sunny',
  'Luna',
  'Milo',
  'Coco',
  'Nora',
  'Leo',
  'Mia',
  'Oliver',
  'Ruby',
  'Finn',
  'Lily',
  'Max',
  'Ivy',
  'Oscar',
  'Zoe',
  'Arlo',
  'Bella',
  'Theo',
  'Nova',
  'Jasper',
  'Hazel',
  'Ollie',
  'Willow',
  'Felix',
  'Lunae',
  'Charlie',
  'Cleo',
  'Archie',
  'Piper',
  'Juno',
  'Toby',
  'Maple',
  'Nico',
  'Skye',
  'Remy',
  'Daisy',
  'Hugo',
  'Poppy',
  'Atlas',
  'Molly',
  'Jade',
  'Otto',
  'Rosie',
  'Kai',
  'Mika',
  'Ash',
  'Iris',
  'Teddy',
] as const;

export function chooseTemporaryAgentName(usedNames: ReadonlySet<string>): string {
  const offset = randomInt(TEMPORARY_AGENT_NAMES.length);
  for (let suffix = 1; ; suffix++) {
    for (let index = 0; index < TEMPORARY_AGENT_NAMES.length; index++) {
      const base = TEMPORARY_AGENT_NAMES[(index + offset) % TEMPORARY_AGENT_NAMES.length]!;
      const name = suffix === 1 ? base : `${base} ${suffix}`;
      if (!usedNames.has(name.toLocaleLowerCase('en-US'))) return name;
    }
  }
}
