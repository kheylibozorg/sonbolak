alter table limit_orders add column if not exists be2_at_r double precision;
alter table limit_orders add column if not exists be2_offset_r double precision;
alter table limit_orders add column if not exists be_close_only integer not null default 0;
alter table limit_orders add column if not exists be_offset_pct double precision;
alter table limit_orders add column if not exists be_fee_lock_r double precision;
alter table limit_orders add column if not exists sl_close_confirm integer not null default 0;

alter table positions add column if not exists be2_at_r double precision;
alter table positions add column if not exists be2_offset_r double precision;
alter table positions add column if not exists be_close_only integer not null default 0;
alter table positions add column if not exists be_offset_pct double precision;
alter table positions add column if not exists be_fee_lock_r double precision;
alter table positions add column if not exists be2_moved integer not null default 0;
