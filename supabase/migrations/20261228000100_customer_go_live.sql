-- 顧客の導入日（customers.go_live_on、20261227000100）を管理者が画面から入れる関数。
-- 導入日は、作業時間の記録で区分を省いたときの導入前・導入後の決め方にだけ使う（記録済みの区分は変えない）。
create function public.set_customer_go_live(p_customer_id uuid, p_go_live_on date)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then
    raise exception '導入日は管理者だけが設定できます' using errcode = 'insufficient_privilege';
  end if;
  if p_go_live_on is not null and (p_go_live_on < date '2000-01-01' or p_go_live_on > (now() at time zone 'Asia/Tokyo')::date + 366) then
    raise exception '導入日を正しく入れてください';
  end if;
  update public.customers set go_live_on = p_go_live_on where id = p_customer_id;
  if not found then
    raise exception '顧客が見つかりません';
  end if;
end;
$$;
revoke all on function public.set_customer_go_live(uuid, date) from public, anon;
grant execute on function public.set_customer_go_live(uuid, date) to authenticated;
