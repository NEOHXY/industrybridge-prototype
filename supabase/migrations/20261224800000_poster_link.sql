-- Posters made before 24 December print the old Netlify address. The site is on GitHub Pages now.
-- Safe to run again: it changes only links that still start with the old address.
update public.posters
set layers = jsonb_set(layers, '{facts,link}',
  to_jsonb(replace(layers -> 'facts' ->> 'link', 'https://industrybridge.netlify.app/', 'https://moyu0717.github.io/industrybridge-platform/')))
where layers -> 'facts' ->> 'link' like 'https://industrybridge.netlify.app/%';
