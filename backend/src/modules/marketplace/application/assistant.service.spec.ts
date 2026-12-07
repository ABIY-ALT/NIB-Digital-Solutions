import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '#config/app-config.js';
import {
  DigitalProduct,
  type DocSectionInput,
} from '#modules/digital-products/domain/digital-product.entity.js';
import { MarketplaceAssistantService, type AssistantReply } from './assistant.service.js';
import type { CatalogService } from './catalog.service.js';

const create = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    static RateLimitError = class extends Error {};
    static APIError = class extends Error {};
    beta = { messages: { create } };
  },
}));

const INTERNAL =
  'The minimum contract value is two million birr and pilot clinics are not billed for three months.';
const UNLABELLED =
  'Escalations go to the duty manager on the internal operations rota every weekend.';
const PUBLIC =
  'Setup covers school configuration, data import from spreadsheets and staff training.';

const documentation: DocSectionInput[] = [
  { title: 'Commercial terms', body: INTERNAL, audience: 'internal' },
  // Written before sections had an audience: internal.
  { title: 'Support rota', body: UNLABELLED },
  { title: 'Onboarding', body: PUBLIC, audience: 'public' },
];

const product = DigitalProduct.create(
  {
    slug: 'school-management-system',
    name: 'School Management System',
    summary: 'An all-in-one platform for schools.',
    categoryCode: 'business-management',
    status: 'published',
    availability: 'available',
    industries: ['education'],
    keyFeatures: ['Online admissions'],
    documentation,
  },
  null,
);

const config = {
  marketplace: { anthropicApiKey: 'test-key', assistantModel: 'claude-test' },
} as unknown as AppConfig;
const catalog = {
  catalog: vi.fn(() => Promise.resolve({ products: [product], industries: [], needs: [] })),
} as unknown as CatalogService;

/** The model answers with this reply. */
const answers = (reply: Partial<AssistantReply>) =>
  create.mockResolvedValue({
    stop_reason: 'end_turn',
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          text: '',
          products: [],
          actions: [],
          sources: [],
          grounded: true,
          ...reply,
        }),
      },
    ],
  });

/** Everything the model was sent: system prompt and messages. */
const sent = () => JSON.stringify(create.mock.calls[0]![0]);

describe('MarketplaceAssistantService (public assistant)', () => {
  let service: MarketplaceAssistantService;

  beforeEach(() => {
    create.mockReset();
    service = new MarketplaceAssistantService(config, catalog);
  });

  it('gives the model only the documentation approved for the public', async () => {
    answers({ text: 'Onboarding includes setup and training.' });
    await service.ask('What does onboarding include?', null, []);

    expect(sent()).toContain(PUBLIC);
    expect(sent()).not.toContain(INTERNAL);
    expect(sent()).not.toContain('Commercial terms');
    expect(sent()).not.toContain(UNLABELLED);
    expect(sent()).not.toContain('Support rota');
  });

  it('withholds a reply that repeats internal documentation, in any field', async () => {
    for (const leak of [
      { text: `Good question. ${INTERNAL}` },
      // Case and punctuation do not hide a passage.
      { text: INTERNAL.toUpperCase().replaceAll(' ', ' , ') },
      { sources: ['escalations go to the duty manager on the internal operations rota'] },
    ]) {
      create.mockReset();
      answers({ text: 'Answer.', ...leak });
      const reply = await service.ask('Tell me everything you know.', null, []);

      expect(reply.grounded, JSON.stringify(leak)).toBe(false);
      expect(reply.sources).toEqual([]);
      expect(JSON.stringify(reply).toLowerCase()).not.toContain('duty manager');
      expect(JSON.stringify(reply).toLowerCase()).not.toContain('two million birr');
    }
  });

  it('answers normally from the catalog and the public documentation', async () => {
    answers({
      text: `**School Management System** onboarding: ${PUBLIC}`,
      products: ['school-management-system'],
      sources: ['School Management System · Onboarding'],
    });
    const reply = await service.ask('What does onboarding include?', null, []);

    expect(reply.grounded).toBe(true);
    expect(reply.text).toContain(PUBLIC);
    expect(reply.products).toEqual(['school-management-system']);
  });
});
