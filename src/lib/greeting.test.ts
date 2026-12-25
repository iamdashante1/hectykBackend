import { expect, it } from 'vitest';
import { greetingName } from './greeting.js';

it.each([
  ['Alicia Brown', 'Alicia'], ['  Marlon  ', 'Marlon'], ['Harbour Bakery Ltd', 'Harbour Bakery Ltd'], ['Smith & Sons', 'Smith & Sons'], ['RT Equipment Co.', 'RT Equipment Co.'],
  ['The Jerk Hut', 'The Jerk Hut'], ['Corey Costa', 'Corey'], ['Theodore Coley', 'Theodore'], ['', ''],
])('%s is greeted as %s', (name, greeting) => expect(greetingName(name)).toBe(greeting));
