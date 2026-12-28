// An address as link text can name another site than the one that opens.
export function linkTargetHint(label: string, href: string) {
  if (!/^(?:https?:\/\/|www\.)\S+$/i.test(label.trim())) return '';
  const site = (url: string) => URL.parse(url, location.href)?.host.replace(/^www\./, '');
  const target = site(href) || href;
  return site(label.trim().replace(/^www\./i, 'https://')) === target ? '' : ' → ' + target;
}
