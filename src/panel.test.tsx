import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mockHost,mount} from 'orca/testing'
import * as panel from './panel'

test('点击会话打开原生聊天并保持列表页码', async () => {
  const rooms = Array.from({length:11}, (_,i) => ({label:'群聊 '+i,value:String(i),stamp:'12:30'}))
  const opened = []
  const host = mockHost({requests:{
    bots:[], status:[{key:'a',name:'助手甲',status:'已连接'}], history:rooms,
    openChat: args => { opened.push(args.id); return true }
  }})
  const view = await mount(panel,{host})
  assert.equal(view.findAll({type:'ListItem'}).length,10)
  await view.press({text:'下一页'})
  await view.press({type:'ListItem'})
  assert.deepEqual(opened,['10'])
  assert.ok(view.find({text:'群聊 10'}))
  await view.unmount()
})

test('连接设置中可添加第二个机器人，原连接不会被覆盖', async () => {
  const host = mockHost({requests:{
    bots:[{label:'issue-bot助手',value:'b'}], status:[{key:'a',name:'助手甲',status:'已连接'}], history:[]
  }})
  const view = await mount(panel,{host})
  await view.press({text:'连接设置'})
  await view.press({text:'添加机器人'})
  assert.ok(view.find({label:'企微 Bot ID'}))
  assert.ok(view.find({label:'企微 Secret'}))
  assert.ok(view.find({text:'保存并开始配对'}))
  await view.press({text:'‹ 返回'})
  assert.ok(view.find({text:'已连接'}))
  await view.unmount()
})

test('连接设置可打开当前机器人的成员姓名', async()=>{
  const host=mockHost({requests:{status:[{key:'a',name:'助手甲',status:'已连接'}],history:[],
    members:[{value:'abc',name:'',label:'姓名待确认 · abc'}]}})
  const view=await mount(panel,{host})
  await view.press({text:'连接设置'})
  await view.press({text:'成员姓名'})
  assert.ok(view.find({label:'选择发送人'}))
  assert.ok(view.find({label:'显示姓名'}))
  await view.unmount()
})

test('首页与设置显示服务器，完整地址按需查看，返回后隐藏',async()=>{
  const url='wss://example.org/relay'
  let copies=0
  const host=mockHost({requests:{status:[],relayEndpoint:url,relayFull:url+'#example',relayCopy:()=>{copies++;return true}}})
  const view=await mount(panel,{host})
  assert.ok(view.find({text:url}))
  await view.press({text:'连接设置'})
  assert.ok(view.find({text:url}))
  assert.equal(view.findAll({label:'完整地址（含私有标识）'}).length,0)
  await view.press({text:'复制完整地址'})
  assert.equal(copies,1)
  assert.ok(view.find({text:'已复制'}))
  await view.press({text:'查看完整地址'})
  assert.ok(view.find({label:'完整地址（含私有标识）'}))
  await view.press({text:'‹ 返回会话'})
  await view.press({text:'连接设置'})
  assert.ok(view.find({text:'查看完整地址'}))
  await view.unmount()
})

test('搜索群编号、切换机器人和清空搜索',async()=>{
  const host=mockHost({requests:{
    relayEndpoint:'',status:[{key:'a',name:'助手甲',status:'已连接'},{key:'b',name:'助手',status:'已连接'}],
    history:key=>key==='a'?[{label:'企微 · 群聊 · abc123',value:'a1',stamp:'12:00'},{label:'我的私聊 · Home',value:'a2',stamp:'11:00'}]:[{label:'企微 · 私聊 · 测试',value:'b1',stamp:'10:00'}]
  }})
  const view=await mount(panel,{host})
  await view.type({label:'搜索会话'},'ABC')
  assert.equal(view.findAll({type:'ListItem'}).length,1)
  assert.ok(view.find({text:'abc123'}))
  await view.press({text:'助手'})
  assert.ok(view.find({text:'测试'}))
  await view.type({label:'搜索会话'},'不存在',{replace:true})
  await view.press({text:'清空搜索'})
  assert.ok(view.find({text:'测试'}))
  await view.unmount()
})

test('名单区分本机和其他设备，同名本机不重复计数，未连接不展示',async()=>{
  const host=mockHost({requests:{relayEndpoint:'wss://example.org/relay',history:[],status:[
    {key:'a',name:'助手甲',status:'已连接',connected:true,relay:'在线',roster:{names:['ISSUE-BOT助手','测试同事'],unknown:1}},
    {key:'b',name:'issue-bot助手',status:'已连接',connected:true,relay:'在线'},
    {key:'c',name:'断开设备',status:'已断开',connected:false}
  ]}})
  const view=await mount(panel,{host})
  assert.ok(view.find({text:'4 个在线'}))
  assert.ok(view.find({text:'其他设备'}))
  assert.ok(view.find({text:'测试同事'}))
  assert.equal(view.findAll({text:'ISSUE-BOT助手'}).length,0)
  assert.ok(view.find({text:'1 个在线机器人暂未显示名称'}))
  await view.unmount()
})
