import { DAY_KEYS } from '../utils/validators.js';

const nStr = { type: ['string', 'null'] };
const nNum = { type: ['number', 'null'] };
const strArr = { type: 'array', items: { type: 'string' } };
const obj = (props) => ({ type: 'object', additionalProperties: false, required: Object.keys(props), properties: props });

const day = obj({ ranges: strArr, closed: { type: ['boolean', 'null'] } });
const photo = obj({ image: { type: 'integer' }, box: { type: 'array', items: { type: 'number' } }, scope: { type: 'string', enum: ['dish', 'section'] } });

// Schéma strict pour OpenAI (structured outputs). Gemini reçoit la même structure via JSON_FORMAT_PROMPT.
export const MENU_RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'menu_extraction',
    strict: true,
    schema: obj({
      restaurant: obj({ name: nStr, city: nStr, address: nStr, phones: strArr, email: nStr, description: nStr, photo: { anyOf: [photo, { type: 'null' }] } }),
      schedules: obj(Object.fromEntries(DAY_KEYS.map((d) => [d, day]))),
      meals: {
        type: 'array',
        items: obj({
          name: { type: 'string' }, section: nStr, price: nNum, category: nStr, photo: { anyOf: [photo, { type: 'null' }] }, page_image: { type: ['integer', 'null'] }, ingredients: strArr, description: nStr,
          is_beverage: { type: 'boolean' },
          variants: { type: 'array', items: obj({ label: { type: 'string' }, price: nNum }) },
          supplements: { type: 'array', items: obj({ name: { type: 'string' }, price: nNum }) },
          confidence: { type: 'number' },
        }),
      },
      promotions: { type: 'array', items: obj({ title: { type: 'string' }, details: nStr }) },
      formulas: { type: 'array', items: obj({ name: { type: 'string' }, price: nNum, details: nStr }) },
      service_notes: strArr,
      missing_information: strArr,
      uncertain_information: { type: 'array', items: obj({ field: { type: 'string' }, reason: { type: 'string' }, confidence: { type: 'number' } }) },
      questions_for_admin: strArr,
    }),
  },
};