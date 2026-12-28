-- v2.30.4: complete Company Owner/Director parity for delivery correction and notifications.
-- Apply after migrations 0064, 0065 and 0066.

create or replace function public.resubmit_tank_delivery_gauge(
 p_review_id uuid,p_submitted_by uuid,p_measured_stock_units numeric,p_measurement_method text,p_notes text default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_review public.tank_delivery_gauge_reviews%rowtype; v_delivery public.tank_deliveries%rowtype; v_tank public.station_tanks%rowtype; v_authorized boolean; v_expected numeric(16,3);
begin
 if p_measured_stock_units is null or p_measured_stock_units<0 then raise exception 'INVALID_MEASURED_STOCK'; end if;
 if p_measurement_method not in ('dip_stick','manual_estimate','electronic_gauge','weigh_scale') then raise exception 'INVALID_MEASUREMENT_METHOD'; end if;
 select * into v_review from public.tank_delivery_gauge_reviews where id=p_review_id for update;
 if not found then raise exception 'DELIVERY_GAUGE_REVIEW_NOT_FOUND'; end if;
 if v_review.status<>'rejected' then raise exception 'DELIVERY_GAUGE_NOT_REJECTED'; end if;
 select exists(select 1 from public.company_members where company_id=v_review.company_id and user_id=p_submitted_by and status='active' and role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR'))
   or exists(select 1 from public.station_members where station_id=v_review.station_id and user_id=p_submitted_by and role='STATION_MANAGER' and status='active') into v_authorized;
 if not v_authorized then raise exception 'MANAGER_OR_OWNER_REQUIRED'; end if;
 select * into v_delivery from public.tank_deliveries where id=v_review.delivery_id and station_id=v_review.station_id;
 select * into v_tank from public.station_tanks where id=v_review.tank_id and station_id=v_review.station_id and status='active' for update;
 if not found or v_delivery.id is null then raise exception 'ACTIVE_TANK_NOT_FOUND'; end if;
 if p_measured_stock_units>v_tank.capacity_units then raise exception 'MEASURED_STOCK_EXCEEDS_CAPACITY'; end if;
 v_expected:=public.calculate_station_tank_book_stock_units(v_tank.id)+v_delivery.quantity_units;
 if v_expected>v_tank.capacity_units then raise exception 'TANK_CAPACITY_EXCEEDED'; end if;
 update public.tank_delivery_gauge_reviews
 set expected_stock_units=v_expected,measured_stock_units=p_measured_stock_units,measurement_method=p_measurement_method,
     status='pending',submitted_by=p_submitted_by,submitted_at=now(),reviewed_by=null,reviewed_at=null,review_note=null,
     submission_notes=nullif(trim(p_notes),'')
 where id=p_review_id returning * into v_review;
 return to_jsonb(v_review);
end $$;
revoke all on function public.resubmit_tank_delivery_gauge(uuid,uuid,numeric,text,text) from public,anon,authenticated;
grant execute on function public.resubmit_tank_delivery_gauge(uuid,uuid,numeric,text,text) to service_role;

-- Keep delivery discrepancy and approval notifications symmetric for Owner and Director.
create or replace function public.alert_tank_delivery_gauge_variance()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare v_delivery public.tank_deliveries%rowtype; v_station_name text; v_severity text; v_fingerprint text;
begin
 select * into v_delivery from public.tank_deliveries where id=new.delivery_id;
 select name into v_station_name from public.stations where id=new.station_id;
 if abs(new.variance_units)<=0.001 then
   update public.operational_anomaly_cases set status='acknowledged',description='A corrected physical tank gauge now matches the expected balance. The delivery still requires owner/director approval before entering official stock.',next_escalation_at=null,updated_at=now()
   where station_id=new.station_id and fingerprint='tank_delivery_gauge_variance:'||new.delivery_id::text and status='open';
   insert into public.notification_inbox(user_id,company_id,station_id,fingerprint,title,message,severity,notification_type,action_path)
   select cm.user_id,new.company_id,new.station_id,'delivery-gauge-review:'||new.id::text||':'||cm.user_id::text,'Delivery gauge approval required',
     coalesce(v_station_name,'Branch')||' submitted delivery '||coalesce(v_delivery.delivery_reference,'unknown')||'. Expected and measured tank balances match ('||new.expected_stock_units||' '||new.unit_of_measure||'). Review and approve the delivery before it enters official stock.',
     'info','delivery_gauge_approval','/inventory'
   from public.company_members cm where cm.company_id=new.company_id and cm.status='active' and cm.role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')
   on conflict(user_id,fingerprint) do update set message=excluded.message,read_at=null,created_at=now();
   return new;
 end if;
 v_severity:=case when new.variance_units<0 then 'critical' else 'warning' end;
 v_fingerprint:='tank_delivery_gauge_variance:'||new.delivery_id::text;
 insert into public.operational_anomaly_cases(company_id,station_id,fingerprint,anomaly_type,severity,title,description,source_table,source_id,status,next_escalation_at,updated_at)
 values(new.company_id,new.station_id,v_fingerprint,'tank_delivery_gauge_variance',v_severity,'Post-delivery tank-gauge discrepancy',
   coalesce(v_station_name,'Branch')||' · delivery '||coalesce(v_delivery.delivery_reference,'unknown')||': expected tank balance '||new.expected_stock_units||' '||new.unit_of_measure||', physical gauge '||new.measured_stock_units||' '||new.unit_of_measure||', variance '||new.variance_units||' '||new.unit_of_measure||'. Owner/director review and an explanation are required.',
   'tank_delivery_gauge_reviews',new.id,'open',now()+interval '1 hour',now())
 on conflict(station_id,fingerprint) do update set severity=excluded.severity,title=excluded.title,description=excluded.description,source_id=excluded.source_id,status='open',occurrence_count=operational_anomaly_cases.occurrence_count+1,last_seen_at=now(),next_escalation_at=now()+interval '1 hour',updated_at=now();
 insert into public.notification_inbox(user_id,company_id,station_id,fingerprint,title,message,severity,notification_type,action_path)
 select recipients.user_id,new.company_id,new.station_id,'tank-gauge-variance:'||new.delivery_id::text||':'||recipients.user_id::text,'Post-delivery tank-gauge discrepancy',
   coalesce(v_station_name,'Branch')||' has a delivery gauge variance of '||new.variance_units||' '||new.unit_of_measure||'. Expected '||new.expected_stock_units||'; measured '||new.measured_stock_units||'. Review the delivery before approving stock.',
   case when new.variance_units<0 then 'critical' else 'warning' end,'operational_anomaly','/inventory'
 from (
   select user_id from public.company_members where company_id=new.company_id and status='active' and role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')
   union select user_id from public.station_members where station_id=new.station_id and status='active' and role='STATION_MANAGER'
 ) recipients
 on conflict(user_id,fingerprint) do update set title=excluded.title,message=excluded.message,severity=excluded.severity,read_at=null,created_at=now();
 return new;
end $$;

create or replace function public.notify_fuel_price_change()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare v_product_name text; v_station_name text; v_message text;
begin
 select name into v_product_name from public.fuel_products where id=new.product_id;
 select name into v_station_name from public.stations where id=new.station_id;
 if tg_op='INSERT' then
   v_message:=coalesce(v_station_name,'Branch')||' manager requested a new '||coalesce(v_product_name,'fuel')||' price: '||new.previous_price_per_unit||' → '||new.proposed_price_per_unit||' per '||new.unit_of_measure||'. Reason: '||new.reason;
   insert into public.notification_inbox(user_id,company_id,station_id,fingerprint,title,message,severity,notification_type,action_path)
   select cm.user_id,new.company_id,new.station_id,'fuel-price-request:'||new.id::text||':'||cm.user_id::text,'Fuel price approval required',v_message,'warning','fuel_price_approval','/inventory'
   from public.company_members cm where cm.company_id=new.company_id and cm.status='active' and cm.role in ('COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR')
   on conflict(user_id,fingerprint) do update set message=excluded.message,severity=excluded.severity,read_at=null,created_at=now();
 elsif old.status='pending' and new.status in ('approved','rejected') then
   v_message:=case when new.status='approved' then 'Your requested '||coalesce(v_product_name,'fuel')||' price was approved and is now active for subsequent meter readings.' else 'Your requested '||coalesce(v_product_name,'fuel')||' price was rejected. Reason: '||coalesce(new.review_note,'Contact the company owner/director.') end;
   insert into public.notification_inbox(user_id,company_id,station_id,fingerprint,title,message,severity,notification_type,action_path)
   values(new.submitted_by,new.company_id,new.station_id,'fuel-price-decision:'||new.id::text,'Fuel price request '||new.status,v_message,case when new.status='approved' then 'success' else 'warning' end,'fuel_price_approval','/inventory')
   on conflict(user_id,fingerprint) do update set message=excluded.message,severity=excluded.severity,read_at=null,created_at=now();
 end if;
 return new;
end $$;
