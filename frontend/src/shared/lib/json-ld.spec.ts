import { describe, expect, it } from 'vitest';
import { jsonLdHtml } from './json-ld';

describe('jsonLdHtml', () => {
  const hostile = {
    name: '</script><form action="//evil.example">',
    featureList: ['<!-- x', '</SCRIPT >'],
  };

  it('leaves no "<" for the HTML parser, so the script element cannot be closed', () => {
    const html = jsonLdHtml(hostile);
    expect(html).not.toContain('<');
    expect(html.toLowerCase()).not.toContain('</script');
  });

  it('still carries exactly the same data', () => {
    expect(JSON.parse(jsonLdHtml(hostile))).toEqual(hostile);
    const plain = { '@type': 'SoftwareApplication', name: 'NIB Pay' };
    expect(jsonLdHtml(plain)).toBe(JSON.stringify(plain));
  });
});
