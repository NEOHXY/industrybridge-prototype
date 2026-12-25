-- IndustryBridge · invitations, bid mails, reminders and posters link to the current website, not to the old prototype.
-- Safe to run again; an address that somebody set by hand stays. (Jira comments already use jira_site_url.)
update public.app_settings set value = 'https://moyu0717.github.io/industrybridge-platform/'
 where key = 'site_url' and value = 'https://neohxy.github.io/industrybridge-prototype/';
