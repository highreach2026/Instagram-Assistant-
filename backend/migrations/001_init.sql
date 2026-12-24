create table if not exists contacts (
  id text primary key,
  mode text not null default 'bot' check (mode in ('bot', 'human')),
  last_at bigint
);

create table if not exists messages (
  id bigint generated always as identity primary key,
  contact_id text not null references contacts(id) on delete cascade,
  role text not null check (role in ('user', 'bot', 'agent')),
  text text not null,
  at bigint not null
);

create table if not exists knowledge (
  id bigint generated always as identity primary key,
  title text not null,
  body text not null
);

create table if not exists rules (
  id bigint generated always as identity primary key,
  keyword text not null,
  reply text not null
);

create table if not exists settings (
  key text primary key,
  value text not null
);

create index if not exists messages_contact_id_id_desc_idx
  on messages (contact_id, id desc);

create index if not exists contacts_last_at_desc_idx
  on contacts (last_at desc nulls last);
