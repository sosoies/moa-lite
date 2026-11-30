import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { Button } from './ui';

type Provider = 'kobis'|'youtube';
type KeyStatus = Record<Provider,{configured:boolean;managed:boolean}>;
const path = '/admin/catalog-providers/config';
export function CatalogProviderSettings() {
  const client = useQueryClient();
  const config = useQuery({queryKey:['catalog-key-settings'],queryFn:()=>api<KeyStatus>(path)});
  const [input,setInput] = useState({kobis:'',youtube:''});
  const save = useMutation({mutationFn:(body:{provider:Provider;key?:string;clear?:true})=>api<KeyStatus>(path,{method:'PATCH',body}),
    onSuccess:(next, body)=>{client.setQueryData(['catalog-key-settings'],next);setInput(previous=>({...previous,[body.provider]:''}));}});
  return <section className="settings-group"><h2>작품 정보 공급자</h2><div className="settings-card">
    {(['kobis','youtube'] as const).map(provider=><div key={provider} className="setting setting-field">
      <label className="field"><span>{provider==='kobis'?'KOBIS 박스오피스':'YouTube 예고편 사전 확인'}</span>
        <input aria-label={provider+' API 키'} value={input[provider]} type="password" autoComplete="new-password" disabled={config.data?.[provider].managed || save.isPending}
          placeholder={config.data?.[provider].managed?'환경변수에서 관리':config.data?.[provider].configured?'키가 저장되어 있어요':'API 키'}
          onChange={e=>setInput({...input,[provider]:e.target.value})}/></label>
      <Button disabled={!input[provider].trim() || save.isPending || config.data?.[provider].managed} onClick={()=>save.mutate({provider,key:input[provider].trim()})}>저장</Button>
      {config.data?.[provider].configured && !config.data[provider].managed && <Button disabled={save.isPending} onClick={()=>save.mutate({provider,clear:true})}>키 지우기</Button>}
    </div>)}
    {(save.isError || config.isError) && <p role="alert">공급자 설정을 처리하지 못했어요. 다시 시도해 주세요.</p>}
  </div></section>;
}
