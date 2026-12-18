import { Badge, Box, IconButton, EmptyState, Separator, Callout, Collapsible, Spinner, atom, read, set, Input, Select, Row, List, ListItem, Stack, Text, Button, plugin, type PanelContext } from 'orca'

type Account = { key:string, name:string, status:string, connected?:boolean, relay?:string, roster?:{names:string[],unknown:number} }
const accounts = atom<Account[]>([])
type Release={version:string,enabled:boolean,running:boolean,message:string}
const release=atom<Release|null>(null)
const current = atom('')
const editing = atom('')
const people = atom<{label:string,value:string,name:string}[]>([])
const member = atom('')
const display = atom('')
async function members(save=false) {
  const key = save ? read(editing) : read(current)
  if (!key || read(busy)) return
  set(busy,true)
  set(error,'')
  try {
    hideAddress()
    if (save) {
      await plugin.request('renameMember',{key,hash:read(member),name:read(display)})
      set(editing,'')
      return
    }
    const list=await plugin.request('members',key) as {label:string,value:string,name:string}[]
    if (!list.length) {set(error,'暂时没有记录到发送人。');return}
    set(people,list)
    set(member,'')
    set(display,'')
    set(editing,key)
  } catch {set(error,'操作失败，请检查姓名或重新打开成员列表。')}
  finally {set(busy,false)}
}
const relayAddress=atom('')
const endpoint=atom('')
const fullAddress=atom('')
const copied=atom(false)
function hideAddress(){
  set(fullAddress,'')
  set(copied,false)
  set(relayAddress,'')
}
async function loadEndpoint(){
  try{set(endpoint,await plugin.request('relayEndpoint') as string || '')}
  catch{set(endpoint,'')}
}
async function addressAction(copy=false){
  set(busy,true)
  set(error,'')
  try{
    if(copy && await plugin.request('relayCopy')){set(copied,true);return}
    if(!copy && read(fullAddress)){set(fullAddress,'');return}
    const address=await plugin.request('relayFull') as string
    if(read(settings))set(fullAddress,address)
  }catch{set(error,'读取地址失败，请重试。')}
  finally{set(busy,false)}
}
async function changeRelay(value:string){
  set(busy,true)
  set(error,'')
  try{
    update(await plugin.request('relay',value) as Account[])
    hideAddress()
    await loadEndpoint()
  }catch{set(error,'保存失败，请粘贴完整的 WSS 中转地址。')}
  finally{set(busy,false)}
}
const adding = atom(false)
const confirming = atom(false)
const bot = atom('')
const bots = atom<{label:string,value:string}[]>([])
const id = atom('')
const secret = atom('')
const busy = atom(false)
type Room = {label:string, value:string, stamp:string}
const rooms = atom<Room[]>([])
const settings = atom(false)
const page = atom(0)
const query=atom('')
function roomInfo(label:string){
  const name=label.replace(/^企微 · /,'')
  if(name==='我的私聊 · Home')return {type:'私聊',title:'我的会话'}
  const match=/^(群聊|私聊) · (.+)$/.exec(name)
  return match?{type:match[1],title:match[2]}:{type:'会话',title:name}
}
function filtered(list:Room[]){
  const q=read(query).trim().toLowerCase()
  return q?list.filter(r=>(r.label+' '+roomInfo(r.label).title).toLowerCase().includes(q)):list
}
const loading = atom(false)
const error = atom('')
const pageSize = 10
let revision = 0

async function refresh() {
  const version = ++revision
  set(loading,true)
  set(error,'')
  try {
    const list = await plugin.request('history',read(current)) as Room[]
    if (version !== revision) return
    set(rooms,list)
    set(page,Math.min(read(page),Math.max(0,Math.ceil(filtered(list).length/pageSize)-1)))
  } catch {
    set(error,'读取会话失败，请刷新重试')
  } finally {
    if (version === revision) set(loading,false)
  }
}

async function openRoom(room: Room) {
  set(error,'')
  try {
    await plugin.request('openChat',{key:read(current),id:room.value})
  } catch {
    set(error,'无法打开此 Orca 会话，请刷新后重试')
  }
}

function select(key:string) {
  set(query,'')
  set(current,key)
  set(page,0)
  set(rooms,[])
  set(confirming,false)
  set(error,'')
  ++revision
  if (key) void refresh()
  else set(loading,false)
}
const statusError='暂时无法读取机器人状态，请稍后重试。'
function update(rows:Account[]) {
  if(read(error)===statusError)set(error,'')
  set(accounts,rows)
  if (!rows.some(r=>r.key===read(current))) select(rows[0]?.key || '')
}
function clearForm() {
  set(adding,false)
  set(confirming,false)
  set(secret,'')
  set(id,'')
  set(error,'')
}
async function run(action:string) {
  if (read(busy)) return
  set(busy,true)
  set(error,'')
  try {
    if (action==='bots') {
      hideAddress()
      const choices = await plugin.request('bots') as {label:string,value:string}[]
      if (!choices.length) { set(error,'暂无未绑定的智能体，请先在 Orca 创建机器人。'); return }
      set(bots,choices)
      set(bot,choices.length===1 ? choices[0].value : '')
      set(adding,true)
      set(confirming,false)
      return
    }
    const args = action==='connect' ? {bot:read(bot),id:read(id),secret:read(secret)} : read(current)
    const result = await plugin.request(action,args) as Account[] | string
    if (typeof result==='string') { set(error,result); return }
    update(result)
    if (action==='connect') select(read(bot))
    if (action!=='status') clearForm()
  } catch {
    if(action!=='status')set(error,'操作失败，请检查 Orca 连接后重试。')
    else if(!read(accounts).length)set(error,statusError)
  } finally { set(busy,false) }
}
export function setup(ctx:PanelContext) {
  ctx.subscriptions.push(plugin.on('status',value=>update(value as Account[])))
  ctx.subscriptions.push(plugin.on('changed',key=>{ if (key===read(current)) void refresh() }))
  ctx.subscriptions.push(plugin.on('relayChanged',value=>{hideAddress();set(endpoint,value as string)}))
  ctx.subscriptions.push(plugin.on('release',value=>set(release,value as Release)))
  void plugin.request('release').then(value=>set(release,value as Release)).catch(()=>{})
  void loadEndpoint()
  void run('status')
}

export default function Panel() {
  const rev=read(release)
  const index = read(page)
  const offset = index * pageSize
  const list = filtered(read(rooms))
  const rows = read(accounts)
  const active = rows.find(r=>r.key===read(current))
  const picker = rows.length ? <Select label="当前机器人" value={read(current)}
    options={rows.map(r=>({value:r.key,label:r.name}))} onChange={v=>select(v)} /> : null
  const connected=active?.connected??active?.status.startsWith('已连接')
  const local=rows.filter(r=>r.connected??r.status.startsWith('已连接'))
  const directory=local.filter(r=>r.relay==='在线'&&r.roster)
    .sort((a,b)=>a.roster!.unknown-b.roster!.unknown)[0]?.roster
  const norm=(name:string)=>name.trim().normalize('NFC').toLowerCase()
  const localIds=new Set(local.filter(r=>r.relay==='在线').map(r=>norm(r.name)))
  const remote=(directory?.names||[]).filter(n=>!localIds.has(norm(n)))
  const unknown=directory?.unknown||0
  const count=local.length+remote.length+unknown
  const relayState=<Badge tone={active?.relay==='在线'?'success':'neutral'}>{active?.relay||'未连接'}</Badge>
  const roster=<Stack gap="md">
    <Separator/>
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Text weight="semibold" size="xs">{read(endpoint)?'中转服务器':'本机机器人'}</Text>
        <Text size="xs" tone={count?'success':'neutral'}>{count+' 个在线'}</Text>
      </Row>
      {read(endpoint)?<Text size="xs" muted>{read(endpoint)}</Text>:null}
      {read(endpoint)&&active?.relay!=='在线'?<Text size="xs" muted>{'当前机器人 · '+(active?.relay||'未连接')}</Text>:null}
    </Stack>
    <Box gap="sm" maxHeight={180} scroll="y">
      {local.map(r=><Row key={r.key} gap="sm" align="center">
        <Text size="xs" tone="success">●</Text>
        <Box grow minWidth={0}><Text size="xs">{r.name}</Text></Box>
        <Text size="xs" muted>{read(endpoint)&&r.relay!=='在线'?'仅本机':'本机'}</Text>
      </Row>)}
      {remote.map(n=><Row key={n} gap="sm" align="center">
        <Text size="xs" tone="success">●</Text>
        <Box grow minWidth={0}><Text size="xs">{n}</Text></Box>
        <Text size="xs" muted>其他设备</Text>
      </Row>)}
      {unknown?<Text size="xs" muted>{unknown+' 个在线机器人暂未显示名称'}</Text>:null}
      {read(endpoint)&&!directory?<Text size="xs" muted>暂未获取其他设备名单</Text>:null}
    </Box>
  </Stack>
  const notice=read(error)?<Callout tone="warning" icon="warning">{read(error)}</Callout>:null
  if (read(editing)) return <Stack gap="md">
    <Button size="sm" variant="ghost" disabled={read(busy)} onPress={()=>{set(editing,'');set(error,'')}}>‹ 返回连接设置</Button>
    <Text size="sm" weight="semibold">{'成员姓名 · '+(rows.find(r=>r.key===read(editing))?.name || '')}</Text>
    <Select label="选择发送人" value={read(member)} placeholder="按成员编号核对"
      options={read(people).map(p=>({label:p.label,value:p.value}))}
      onChange={v=>{set(member,v);set(display,read(people).find(p=>p.value===v)?.name || '')}} />
    <Input label="显示姓名" value={read(display)} onChange={v=>set(display,v)} />
    <Text size="sm" muted>只影响后续消息的发送人称呼，不改变权限。留空保存后，下次发言自动查询通讯录。</Text>
    {notice}
    <Button size="sm" disabled={read(busy)||!read(member)} onPress={()=>members(true)}>保存姓名</Button>
  </Stack>
  if (read(adding)) return <Stack gap="md">
    <Button size="sm" variant="ghost" disabled={read(busy)} onPress={()=>clearForm()}>‹ 返回</Button>
    <Text size="sm" weight="semibold">添加机器人</Text>
    <Select label="选择已有的 Orca 智能体" value={read(bot)} placeholder="请选择智能体"
      options={read(bots)} onChange={v=>set(bot,v)} />
    <Input label="企微 Bot ID" value={read(id)} onChange={v=>set(id,v)} />
    <Input label="企微 Secret" type="password" value={read(secret)} onChange={v=>set(secret,v)} />
    <Text size="sm" muted>保存后会立即连接。若旧客户端还在运行，请先停用对应的企微连接，避免抢占。</Text>
    {notice}
    <Button size="sm" disabled={read(busy)||!read(bot)||!read(id)||!read(secret)} onPress={()=>run('connect')}>保存并开始配对</Button>
  </Stack>
  const serverForm=<Stack gap="sm">
    <Input label={read(endpoint)?'更换中转服务器地址':'中转服务器地址'} type="password" placeholder="wss://…" value={read(relayAddress)} onChange={v=>set(relayAddress,v)} />
    <Text muted size="xs">本机所有机器人共用。请粘贴含私有标识的完整地址。</Text>
    <Row justify="between">
      <Button size="xs" disabled={read(busy)||!read(relayAddress).trim()} onPress={()=>changeRelay(read(relayAddress))}>保存地址</Button>
      {read(endpoint)?<Button variant="ghost" tone="danger" size="xs" disabled={read(busy)} onPress={()=>changeRelay('')}>关闭协作</Button>:null}
    </Row>
  </Stack>
  if (read(settings)) return <Stack gap="lg">
    <Row justify="between" align="center">
      <Button size="sm" variant="ghost" onPress={()=>{hideAddress();clearForm();set(settings,false)}}>‹ 返回会话</Button>
      <Button icon="add" size="xs" variant="outline" disabled={read(busy)} onPress={()=>run('bots')}>添加机器人</Button>
    </Row>
    <Box border radius="lg" padding="md" gap="md">
      <Text size="sm" weight="semibold">机器人连接</Text>
      {picker}
      {active ? <Stack gap="sm">
        <Text tone={connected?'success':'warning'} size="xs">{active.status}</Text>
        <Row gap="sm">
          <Button size="xs" icon="edit" variant="outline" disabled={read(busy)} onPress={()=>members()}>成员姓名</Button>
          <Button size="xs" icon="refresh" variant="outline" disabled={read(busy)} onPress={()=>run('retry')}>重新连接</Button>
        </Row>
        <Separator/>
        {read(confirming) ? <Stack gap="sm">
          <Text size="sm">{'清除「'+active.name+'」的连接和配对？Orca 会话会保留。'}</Text>
          <Row>
            <Button size="sm" tone="danger" disabled={read(busy)} onPress={()=>run('stop')}>确认断开并清除</Button>
            <Button size="sm" variant="ghost" onPress={()=>set(confirming,false)}>取消</Button>
          </Row>
        </Stack> : <Button size="xs" variant="ghost" tone="danger" onPress={()=>set(confirming,true)}>断开并清除配对</Button>}
      </Stack> : <Text size="sm" muted>添加机器人后即可在这里管理连接。</Text>}
    </Box>
    <Box border radius="lg" padding="md" gap="md">
      <Row justify="between" align="center"><Text size="sm" weight="semibold">跨设备协作</Text>{relayState}</Row>
      {read(endpoint) ? <Stack gap="sm">
        <Text muted size="xs">中转服务器</Text>
        <Text size="sm">{read(endpoint)}</Text>
        <Row gap="xs">
          <Button size="xs" icon={read(copied)?'check':'copy'} variant="outline" disabled={read(busy)} onPress={()=>addressAction(true)}>{read(copied)?'已复制':'复制完整地址'}</Button>
          <Button size="xs" variant="ghost" disabled={read(busy)} onPress={()=>addressAction()}>{read(fullAddress)?'隐藏完整地址':'查看完整地址'}</Button>
        </Row>
        {read(fullAddress)?<Input label="完整地址（含私有标识）" value={read(fullAddress)} />:null}
        <Text muted size="xs">共用地址的设备可以看到彼此的机器人名称。仅向可信设备分享。</Text>
        <Separator/>
        <Collapsible title="更换服务器或关闭协作">{serverForm}</Collapsible>
      </Stack> : serverForm}
    </Box>
    {rev?<Box border radius="lg" padding="md" gap="sm">
      <Row justify="between" align="center">
        <Text size="xs" weight="semibold">{'插件更新 · v'+rev.version}</Text>
        <Button size="xs" variant="ghost" disabled={rev.running} onPress={()=>plugin.request('releaseCheck')}>检查并更新</Button>
      </Row>
      <Row justify="between" align="center">
        <Text size="xs" muted>{rev.enabled?'空闲时自动更新':'自动更新已关闭'}</Text>
        <Button size="xs" variant="outline" onPress={()=>plugin.request('releaseToggle',!rev.enabled)}>{rev.enabled?'关闭':'开启'}</Button>
      </Row>
      {rev.message?<Text size="xs" muted>{rev.message}</Text>:null}
    </Box>:null}
    {notice}
  </Stack>
  return <Stack gap="lg">
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Text size="sm" weight="semibold">企业微信</Text>
        <Button size="xs" icon="settings" variant="ghost" onPress={()=>set(settings,true)}>连接设置</Button>
      </Row>
      {rows.length>0 && rows.length<=3 && rows.every(r=>r.name.length<=16)?
        <Row gap="xs">{rows.map(r=><Button key={r.key} icon="bot" size="xs"
          variant={r.key===read(current)?'solid':'outline'} tone={r.key===read(current)?'accent':'neutral'}
          onPress={()=>{if(r.key!==read(current))select(r.key)}}>{r.name}</Button>)}</Row>:picker}
      {active && !connected?<Callout tone="warning">{active.status}</Callout>:null}
    </Stack>
    {notice}
    {active?<Stack gap="sm">
      <Row justify="between" align="center">
        <Row gap="sm" align="center"><Text size="xs" weight="semibold">最近会话</Text><Text size="xs" muted>{String(list.length)}</Text></Row>
        <Row align="center" gap="xs">
          {connected?<Badge tone="success">已连接</Badge>:null}
          <IconButton label="刷新" icon="refresh" size="xs" variant="ghost" disabled={read(loading)} onPress={()=>refresh()}/>
        </Row>
      </Row>
      {read(rooms).length||read(query)?<Input labelHidden label="搜索会话" type="search" placeholder="搜索名称、群编号或会话类型"
        value={read(query)} onChange={v=>{set(query,v);set(page,0)}}/>:null}
      {list.length ? <List label="会话列表">
        {list.slice(offset,offset+pageSize).map(item=>{
          const {type,title}=roomInfo(item.label)
          return <ListItem key={item.value} onPress={()=>openRoom(item)}>
            <Box direction="row" gap="md" align="center" paddingY="xs">
              <Badge tone={type==='私聊'?'accent':'neutral'}>{type}</Badge>
              <Box grow minWidth={0}><Text size="xs" truncate weight="medium">{title}</Text></Box>
              <Text muted size="xs">{item.stamp}</Text>
            </Box>
          </ListItem>
        })}
      </List> : read(loading)?<Spinner label="正在读取会话"/>:read(query)?
        <EmptyState icon="search" title="没有匹配的会话"><Button size="xs" variant="ghost" onPress={()=>{set(query,'');set(page,0)}}>清空搜索</Button></EmptyState>:
        <EmptyState icon="bot" title="还没有会话" description="在企微中私聊机器人，或在群里 @ 它。"/>}
      {list.length > pageSize ? <Row justify="between" align="center">
        <Button size="xs" variant="ghost" disabled={!index} onPress={()=>set(page,index-1)}>上一页</Button>
        <Text muted size="xs">{(index+1) + ' / ' + Math.ceil(list.length/pageSize)}</Text>
        <Button size="xs" variant="ghost" disabled={offset+pageSize>=list.length} onPress={()=>set(page,index+1)}>下一页</Button>
      </Row> : null}
    </Stack>:<EmptyState icon="bot" title="连接你的第一个机器人" description="在连接设置中添加企微机器人，开始接收会话。"/>}
    {rows.length||read(endpoint)?roster:null}
  </Stack>
}
