import { describe, expect, it } from 'vitest';
import { isWhitelisted, matchKeywords, normalizeAddress, parseSender, whitelistEntry } from './mail';
import { ilikeTerm } from './repo';
import { bodyDoc } from '../pages/EmailPage';

describe('mail helpers', () => {
  it('reads addresses', () => {
    expect(normalizeAddress('"Jane" <JANE@X.com>')).toBe('jane@x.com');
    expect(parseSender('Jane Doe <jane@x.com>')).toEqual({ address: 'jane@x.com', name: 'Jane Doe' });
  });
  it('matches keywords in any part, ignoring styles and case', () => {
    expect(matchKeywords(['Casino', 'red'], { sender: 'a@b.com', subject: 'Hello', body: '<style>p{color:red}</style><p>CASINO night</p>' })).toEqual(['Casino']);
  });
  it('checks the whitelist by address or domain', () => {
    expect(isWhitelisted('Bob <bob@mail.shop.com>', ['@shop.com'])).toBe(true);
    expect(isWhitelisted('bob@notshop.com', ['@shop.com'])).toBe(false);
    expect(isWhitelisted('a@b.com', ['a@b.com'])).toBe(true);
  });
  it('cleans whitelist entries', () => {
    expect(whitelistEntry(' Shop.com ')).toBe('@shop.com');
    expect(whitelistEntry('@shop.com')).toBe('@shop.com');
    expect(whitelistEntry('Bob <Bob@Shop.com>')).toBe('bob@shop.com');
    expect(whitelistEntry('nonsense')).toBe('');
  });
  it('quotes search terms for the database filter', () => {
    expect(ilikeTerm('50% off, "now"')).toBe('"%50\\% off, \\"now\\"%"');
  });
  it('blocks remote images unless asked', () => {
    expect(bodyDoc({ body: '<img src="https://t.co/x.gif">', body_type: 'html' }, false)).toContain("img-src data:;");
    expect(bodyDoc({ body: '<b>', body_type: 'text' }, false)).toContain('&lt;b&gt;');
  });
});
