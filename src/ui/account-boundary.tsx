import { useSyncExternalStore, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { accountStatus, exportAccountDraft, isAccountEdition, logoutAccount, releaseAccount, reopenAccount, subscribeAccount } from '@/lib/identity-account';
import { useTheme } from './theme';

export function AccountBoundary({ children }: { children: ReactNode }) {
  const status = useSyncExternalStore(subscribeAccount, accountStatus, accountStatus);
  const { c } = useTheme();
  if (!isAccountEdition()) return <>{children}</>;
  const button = (label: string, action: () => void, disabled = false) => <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={action} style={{ padding:8, opacity:disabled?0.45:1 }}><Text style={{color:c.accent,fontWeight:'600'}}>{label}</Text></Pressable>;
  return <View style={{flex:1,backgroundColor:c.bg}}>
    <View style={{paddingHorizontal:12,paddingVertical:6,borderBottomWidth:1,borderBottomColor:c.border,flexDirection:'row',alignItems:'center',flexWrap:'wrap',gap:8}}>
      <Text style={{color:c.text,fontWeight:'600'}}>练迹账号版 · {status.email}</Text>
      <Text style={{color:c.text}}>{status.pending?'正在保存…':status.message}</Text>
      {status.phase==='ready' && button('释放编辑权',()=>void releaseAccount(),status.pending>0)}
      {button('退出账号',()=>void logoutAccount(),status.pending>0||status.hasDraft)}
      {button('返回工作台',()=>{ location.assign('https://hub.openmakers.cn/project-web-hub/'); },status.pending>0||status.hasDraft)}
    </View>
    {status.phase==='ready' ? <View style={{flex:1}}>{children}</View> : <View style={{flex:1,justifyContent:'center',alignItems:'center',padding:24,gap:12}}>
      {status.phase==='loading'?<ActivityIndicator color={c.accent}/>:<Text style={{color:c.text,textAlign:'center'}}>{status.message}</Text>}
      {status.hasDraft&&button('导出未确认的备份',exportAccountDraft)}
      {status.phase!=='loading'&&button('重新打开账号版',reopenAccount,status.pending>0)}
    </View>}
  </View>;
}
