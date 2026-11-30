import { describe, expect, it } from 'vitest';
import { isWhitelisted, matchKeywords, normalizeAddress, parseSender, whitelistEntry } from './mail';
import { likePattern, orTerm } from './repo';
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
  it('makes a contains pattern that takes wildcards literally', () => {
    expect(likePattern('50%_off')).toBe('%50\\%\\_off%');
    expect(likePattern('sinatra')).toBe('%sinatra%');
    expect(orTerm('a"b')).toBe('"%a\\"b%"');
  });
  it('blocks remote images unless asked', () => {
    expect(bodyDoc({ body: '<img src="https://t.co/x.gif">', body_type: 'html' }, false)).toContain("img-src data:;");
    expect(bodyDoc({ body: '<b>', body_type: 'text' }, false)).toContain('&lt;b&gt;');
  });
});

describe('mailboxes', () => {
  it('counts an alias as part of its mailbox', async () => {
    const { mailboxOf } = await import('./repo');
    const boxes = [{ account: 'cjbrowning7@outlook.com', emails: 5460, addresses: ['chris.browning@live.com', 'cjbrowning7@outlook.com'] }];
    expect(mailboxOf('chris.browning@live.com', boxes)).toBe('cjbrowning7@outlook.com');
    expect(mailboxOf('other@x.com', boxes)).toBe('other@x.com');
  });
});
