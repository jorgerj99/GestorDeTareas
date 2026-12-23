-- Quita lo de la versión anterior (Apps Script), si se llegó a crear
drop function if exists public.avisos_pendientes(text);
drop function if exists public.aviso_enviado(text,text,uuid,text);
drop table if exists public.avisos_log;

create table if not exists public.gmail_tokens (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text, refresh_token text not null
);
create table if not exists public.gmail_estados (
  estado uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  creado timestamptz not null default now()
);
-- Solo el servidor puede leer estas tablas
alter table public.gmail_tokens enable row level security;
alter table public.gmail_estados enable row level security;
revoke all on public.gmail_tokens, public.gmail_estados from anon, authenticated;
grant select, insert, update, delete on public.gmail_tokens, public.gmail_estados, public.tasks, public.trips to service_role;

-- Un aviso ya enviado no se vuelve a enviar al editar la tarea
create or replace function public.conserva_enviado() returns trigger language plpgsql as $$
begin
  if old.remind_sent and new.remind_at is not distinct from old.remind_at
     and new.remind_email is not distinct from old.remind_email then
    new.remind_sent := true;
  end if;
  return new;
end $$;
create or replace trigger conserva_enviado before update on public.tasks for each row execute function public.conserva_enviado();
create or replace trigger conserva_enviado before update on public.trips for each row execute function public.conserva_enviado();

create extension if not exists pg_cron;
create extension if not exists pg_net;
