import { getCompanyEnterpriseRestriction } from '../services/enterpriseBillingRestrictions.js';
import {Router} from 'express';
export default function meRoutes(){
  const r=Router();

  // Fast role bootstrap for the frontend. Keep this endpoint limited to the two
  // membership tables so optional dashboard enrichment cannot leave the user
  // stuck on a generic loading screen or hide an otherwise valid Owner role.
  r.get('/role',async(req,res,next)=>{
    try{
      const [{data:companies,error},{data:stationMemberships,error:smError}]=await Promise.all([
        req.supabase.from('company_members')
          .select('company_id,role,status,companies(id,name,currency,trial_started_at,trial_ends_at)')
          .eq('user_id',req.user.id).eq('status','active')
          .in('role',['COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR']),
        req.supabase.from('station_members').select('station_id,role,status')
          .eq('user_id',req.user.id).eq('status','active'),
      ]);
      if(error)throw error;
      if(smError)throw smError;
      res.json({data:{
        user:{id:req.user.id,email:req.user.email,phone:req.user.phone,
          displayName:req.user.user_metadata?.full_name||req.user.user_metadata?.name||req.user.user_metadata?.display_name||req.user.email||'User'},
        companies:companies||[],
        stations:[],
        stationMemberships:stationMemberships||[],
        roleResolved:true,
      }});
    }catch(e){next(e);}
  });

  r.get('/',async(req,res,next)=>{
    try{
      const [{data:companies,error},{data:stationMemberships,error:smError}]=await Promise.all([
        req.supabase.from('company_members')
          .select('company_id,role,status,companies(id,name,currency,trial_started_at,trial_ends_at)')
          .eq('user_id',req.user.id).eq('status','active')
          .in('role',['COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR']),
        req.supabase.from('station_members').select('station_id,role,status')
          .eq('user_id',req.user.id).eq('status','active'),
      ]);
      if(error)throw error;
      if(smError)throw smError;

      // Fetch all owner/director branches in one round trip instead of one query per company.
      const ownerCompanyIds=[...new Set((companies||[]).map(m=>m.company_id))];
      const companyRoleById=new Map((companies||[]).map(m=>[m.company_id,m.role]));
      const stationRoleById=new Map((stationMemberships||[]).map(m=>[m.station_id,m.role]));
      const ownerStationsResult=ownerCompanyIds.length
        ? await req.supabase.from('stations').select('id,company_id,name,address,status').in('company_id',ownerCompanyIds)
        : {data:[],error:null};
      if(ownerStationsResult.error)throw ownerStationsResult.error;
      const memberStationIds=[...new Set((stationMemberships||[]).map(m=>m.station_id))];
      const memberStationsResult=memberStationIds.length
        ? await req.supabase.from('stations').select('id,company_id,name,address,status').in('id',memberStationIds)
        : {data:[],error:null};
      if(memberStationsResult.error)throw memberStationsResult.error;

      // Preserve the former merge precedence: explicit station membership metadata wins on duplicates.
      const stationRows=[
        ...(ownerStationsResult.data||[]).map(s=>({...s,companyRole:companyRoleById.get(s.company_id)})),
        ...(memberStationsResult.data||[]).map(s=>({...s,stationRole:stationRoleById.get(s.id)})),
      ];
      const unique=[...new Map(stationRows.map(s=>[s.id,s])).values()];
      if(unique.length){
        const companyIds=[...new Set(unique.map(s=>s.company_id))];
        const companyRows=await req.supabase.from('companies').select('id,name,currency').in('id',companyIds);
        if(companyRows.error)throw companyRows.error;
        const companyById=new Map((companyRows.data||[]).map(c=>[c.id,c]));
        for(const station of unique){
          const company=companyById.get(station.company_id);
          station.company_name=company?.name||'Company';
          station.company_currency=company?.currency||'NGN';
        }
      }

      // Keep the database-side aggregate (it avoids transferring membership rows),
      // but treat it as optional profile enrichment with a strict time bound. A slow
      // aggregate must not prevent the already-resolved membership profile returning.
      let teamCount=null;
      if(unique.length){
        let timeout;
        try{
          const result=await Promise.race([
            req.supabase.rpc('count_active_station_team_members',{
              p_actor_user_id:req.user.id,
              p_station_ids:unique.map(s=>s.id),
            }),
            new Promise(resolve=>{timeout=setTimeout(()=>resolve({error:new Error('TEAM_COUNT_TIMEOUT')}),2500);}),
          ]);
          if(!result.error){
            const count=Number(result.data||0);
            if(Number.isSafeInteger(count)&&count>=0)teamCount=count;
          }
        }catch{/* Team count is optional; the company dashboard loads its own summary. */}
        finally{clearTimeout(timeout);}
      }

      const entitlementCompanyId=(companies||[])[0]?.company_id||unique[0]?.company_id||null;
      let access=null;
      if(entitlementCompanyId){
        const [company,subscription,groupLink]=await Promise.all([
          req.supabase.from('companies').select('trial_started_at,trial_ends_at').eq('id',entitlementCompanyId).maybeSingle(),
          req.supabase.from('company_subscriptions').select('status,current_period_end,plan').eq('company_id',entitlementCompanyId).maybeSingle(),
          req.supabase.from('petroleum_group_companies').select('group_id,station_limit').eq('company_id',entitlementCompanyId).eq('status','active').maybeSingle(),
        ]);
        if(company.error)throw company.error;
        if(subscription.error)throw subscription.error;
        if(groupLink.error)throw groupLink.error;
        const trialEndsAt=company.data?.trial_ends_at||null;
        const trialActive=!!trialEndsAt&&new Date(trialEndsAt).getTime()>Date.now();
        let groupEntitlement=null;
        if(groupLink.data?.group_id){
          const [g,gs]=await Promise.all([
            req.supabase.from('petroleum_groups').select('name,status').eq('id',groupLink.data.group_id).maybeSingle(),
            req.supabase.from('petroleum_group_subscriptions').select('status,current_period_end,company_limit,station_limit').eq('group_id',groupLink.data.group_id).maybeSingle(),
          ]);
          if(g.error)throw g.error;
          if(gs.error)throw gs.error;
          groupEntitlement={
            groupId:groupLink.data.group_id,
            groupName:g.data?.name||'Petroleum group',
            status:gs.data?.status||'inactive',
            currentPeriodEnd:gs.data?.current_period_end||null,
            companyLimit:gs.data?.company_limit||0,
            stationLimit:gs.data?.station_limit||0,
            companyStationLimit:groupLink.data.station_limit,
          };
        }
        const groupActive=!!groupEntitlement&&groupEntitlement.status==='active'&&!!groupEntitlement.currentPeriodEnd&&new Date(groupEntitlement.currentPeriodEnd).getTime()>Date.now();
        const paidActive=groupLink.data?groupActive:(subscription.data?.status==='active'&&!!subscription.data.current_period_end&&new Date(subscription.data.current_period_end).getTime()>Date.now());
        access={
          companyId:entitlementCompanyId,
          trialStartedAt:company.data?.trial_started_at||null,
          trialEndsAt,
          trialActive:groupLink.data?false:trialActive,
          trialExpired:groupLink.data?!groupActive:(!!trialEndsAt&&!trialActive&&!paidActive),
          paidActive,
          plan:groupLink.data?(groupActive?'group_enterprise':null):(paidActive?subscription.data.plan:null),
          groupEnterprise:groupEntitlement,
        };
        if(!groupLink.data){
          try{access.enterpriseRestrictions=await getCompanyEnterpriseRestriction(req.supabase,entitlementCompanyId);}
          catch{access.enterpriseRestrictions={stage:0,active:false,ownerRestricted:false,managerRestricted:false,unavailable:true};}
        }
      }
      res.json({data:{
        user:{
          id:req.user.id,
          email:req.user.email,
          phone:req.user.phone,
          displayName:req.user.user_metadata?.full_name||req.user.user_metadata?.name||req.user.user_metadata?.display_name||req.user.email||'User',
        },
        companies:companies||[],
        stations:unique,
        stationMemberships:stationMemberships||[],
        teamCount,
        access,
      }});
    }catch(e){next(e);}
  });
  return r;
}
