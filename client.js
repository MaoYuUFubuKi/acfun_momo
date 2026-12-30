// A 站插件设置页（Client 半边）
// 注册在「设置 → 插件」里，自带一页；配置从 /acfun_momo/config 读写。
window.__ModuleLoader__.load({
  id: 'acfun_momo',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = '/acfun_momo/config'
    const API_LOGIN = '/acfun_momo/login'

    const FEATURE_LABELS = {
      account: '账号查询',
      signin: '签到',
      feeds: '关注动态',
      comments: '读评论',
      comment: '发评论',
      commentDelete: '删评论',
      like: '点赞',
      favorite: '收藏',
      banana: '投蕉',
      follow: '关注',
      unfollow: '取关',
      search: '搜索 / 内容信息',
      patrol: '巡逻',
      daily: '每日一轮',
      mobile: '手机操作',
      article: '发文章',
      dm: '私信',
      notify: '消息中心',
      liveGift: '直播礼物',
      userList: '关注/粉丝列表',
      badge: '守护徽章',
      danmaku: '发弹幕',
      commentLike: '评论点赞',
      flow: '流程引擎',
      square: '动态区',
      live: '直播监控',
      moment: '网页发动态',
      report: '举报广告',
      articleUpdate: '改文章',
      videoUpload: '投视频',
      contribute: '稿件列表',
      dress: '装扮',
      engage: '批量互动',
      favorites: '收藏夹',
      history: '本地记录',
      login: '登录绑定',
      noticeAck: '通知标记',
      observe: '内容观察',
      bangumi: '番剧解锁',
      contentInfo: '内容信息',
      at: '看@我的',
      articleImages: '文章图片',
      followBack: '回关',
      dynamics: '看动态',
      watch: '消息监听',
      emotions: '表情包',
      proactive: '定时计划',
    }

    function clone(value) {
      return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value))
    }

    function setIn(obj, path, value) {
      const next = clone(obj)
      const keys = path.split('.')
      let cur = next
      for (const key of keys.slice(0, -1)) {
        if (cur[key] == null || typeof cur[key] !== 'object') cur[key] = {}
        cur = cur[key]
      }
      cur[keys[keys.length - 1]] = value
      return next
    }

    const rowStyle = { display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }
    const labelStyle = { fontSize: 12, opacity: 0.64, letterSpacing: '0.01em' }
    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '9px 11px',
      borderRadius: 9,
      border: '1px solid color-mix(in srgb, currentColor 16%, transparent)',
      background: 'color-mix(in srgb, currentColor 3%, transparent)',
      color: 'inherit',
      fontSize: 13,
      fontFamily: 'inherit',
      outline: 'none',
    }
    const groupStyle = {
      border: '1px solid color-mix(in srgb, currentColor 10%, transparent)',
      borderRadius: 14,
      padding: '18px 18px 6px',
      marginBottom: 16,
      background: 'color-mix(in srgb, currentColor 3%, transparent)',
    }
    const h3 = { margin: '0 0 14px', fontSize: 14, fontWeight: 650, display: 'flex', alignItems: 'center', gap: 8 }
    const favBtnStyle = {
      padding: '7px 14px',
      borderRadius: 9,
      border: '1px solid color-mix(in srgb, currentColor 16%, transparent)',
      background: 'color-mix(in srgb, currentColor 6%, transparent)',
      color: 'inherit',
      cursor: 'pointer',
      fontSize: 13,
      whiteSpace: 'nowrap',
    }
    const favSmallBtn = {
      padding: '4px 10px',
      borderRadius: 7,
      border: '1px solid color-mix(in srgb, currentColor 16%, transparent)',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      fontSize: 12,
      whiteSpace: 'nowrap',
    }

    function Field({ label, value, onChange, placeholder, type }) {
      return h(
        'label',
        { style: rowStyle },
        h('span', { style: labelStyle }, label),
        h('input', {
          type: type || 'text',
          style: inputStyle,
          value: value == null ? '' : String(value),
          placeholder: placeholder || '',
          onChange: (e) => onChange(e.target.value),
        }),
      )
    }

    function SectionTitle({ children, style }) {
      return h(
        'h3',
        { style: { ...h3, ...(style || {}) } },
        h('span', {
          style: {
            width: 3,
            height: 14,
            borderRadius: 2,
            background: 'linear-gradient(180deg, #60a5fa, #2563eb)',
            flex: '0 0 auto',
          },
        }),
        children,
      )
    }

    function Toggle({ checked, onChange, label }) {
      return h(
        'label',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '8px 10px',
            borderRadius: 9,
            border: '1px solid color-mix(in srgb, currentColor 9%, transparent)',
            background: checked ? 'color-mix(in srgb, #3b82f6 8%, transparent)' : 'transparent',
            cursor: 'pointer',
            fontSize: 13,
            userSelect: 'none',
            minWidth: 0,
          },
        },
        h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label),
        h(
          'span',
          {
            role: 'switch',
            'aria-checked': checked,
            style: {
              position: 'relative',
              width: 32,
              height: 18,
              borderRadius: 999,
              flex: '0 0 auto',
              background: checked ? '#3b82f6' : 'color-mix(in srgb, currentColor 20%, transparent)',
              transition: 'background .15s',
            },
          },
          h('span', {
            style: {
              position: 'absolute',
              top: 2,
              left: checked ? 16 : 2,
              width: 14,
              height: 14,
              borderRadius: '50%',
              background: '#fff',
              transition: 'left .15s',
              boxShadow: '0 1px 2px rgba(0,0,0,.25)',
            },
          }),
        ),
        h('input', {
          type: 'checkbox',
          checked,
          onChange: (e) => onChange(e.target.checked),
          style: { position: 'absolute', opacity: 0, width: 0, height: 0 },
        }),
      )
    }

    function Panel() {
      const [settings, setSettings] = React.useState(null)
      const [error, setError] = React.useState('')
      const [note, setNote] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [coordsText, setCoordsText] = React.useState('')
      const [logins, setLogins] = React.useState({})
      const [qr, setQr] = React.useState(null)
      const [followAuthor, setFollowAuthor] = React.useState(true)
      const [loginBusy, setLoginBusy] = React.useState('')
      const [chromeMsg, setChromeMsg] = React.useState('')
      const [phoneMode, setPhoneMode] = React.useState('usb')
      const [phoneAddr, setPhoneAddr] = React.useState('')
      const [phoneBusy, setPhoneBusy] = React.useState(false)
      const [phoneInfo, setPhoneInfo] = React.useState(null)
      const [phoneError, setPhoneError] = React.useState('')
      const [favRows, setFavRows] = React.useState(null)
      const [favName, setFavName] = React.useState('')
      const [favBusy, setFavBusy] = React.useState(false)
      const [favNote, setFavNote] = React.useState('')
      const [favError, setFavError] = React.useState('')
      const [watchState, setWatchState] = React.useState(null)
      const [watchBusy, setWatchBusy] = React.useState(false)
      const [watchMsg, setWatchMsg] = React.useState('')
      const [liveRows, setLiveRows] = React.useState([])
      const [liveBusy, setLiveBusy] = React.useState(false)
      const [liveMsg, setLiveMsg] = React.useState('')
      const [liveUid, setLiveUid] = React.useState('')
      const [liveName, setLiveName] = React.useState('')
      const [liveAutoRecord, setLiveAutoRecord] = React.useState(false)
      const [liveNotify, setLiveNotify] = React.useState(true)
      const [liveMeta, setLiveMeta] = React.useState({ checkIntervalSec: 60, recordMaxMinutes: 360, outDir: '', recordEnabled: true })
      const [picker, setPicker] = React.useState(null)
      const [fsMeta, setFsMeta] = React.useState({ defaultDir: '', workDir: '' })
      const [wakeInfo, setWakeInfo] = React.useState(null)
      const dirtyRef = React.useRef(false)

      // ── 消息监听（后台定时对比评论数）──
      async function watchCall(action) {
        const r = await fetch('/acfun_momo/watch', {
          method: action === 'load' ? 'GET' : 'POST',
          headers: { 'content-type': 'application/json' },
          body: action === 'load' ? undefined : JSON.stringify({ action }),
        })
        const j = await r.json().catch(() => ({}))
        if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status))
        return j
      }

      async function loadWatch() {
        setWatchBusy(true); setWatchMsg('')
        try {
          const j = await watchCall('load')
          setWatchState(j)
        } catch (e) {
          setWatchMsg(String((e && e.message) || e))
        } finally {
          setWatchBusy(false)
        }
      }

      async function toggleWatch(on) {
        setWatchBusy(true); setWatchMsg('')
        try {
          await watchCall(on ? 'on' : 'off')
          setWatchMsg(on ? '监听已开（每 ' + ((watchState && watchState.intervalSec) || 300) + ' 秒查一次）' : '监听已关')
          await loadWatch()
        } catch (e) {
          setWatchMsg(String((e && e.message) || e))
        } finally {
          setWatchBusy(false)
        }
      }

      async function watchOnce() {
        setWatchBusy(true); setWatchMsg('')
        try {
          const j = await watchCall('once')
          setWatchMsg(j.totalNew > 0 ? '发现 ' + j.totalNew + ' 条新评论' : '跑完了，没新评论')
          await loadWatch()
        } catch (e) {
          setWatchMsg(String((e && e.message) || e))
        } finally {
          setWatchBusy(false)
        }
      }

      // ── 收藏夹管理（走 /acfun_momo/favorites，网页 API，不用手机）──
      async function favCall(payload) {
        const r = await fetch('/acfun_momo/favorites', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const j = await r.json().catch(() => ({}))
        if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status))
        return j
      }

      async function loadWakeInfo() {
        try {
          const r = await fetch('/acfun_momo/session')
          const j = await r.json()
          if (j.ok) setWakeInfo(j)
        } catch {}
      }
      async function bindAutoSession() {
        if (!wakeInfo || !wakeInfo.auto) return
        update('proactive.sessionId', wakeInfo.auto)
        try {
          const j = await fetch('/acfun_momo/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: wakeInfo.auto }) }).then((x) => x.json())
          if (j.ok) setWakeInfo(j)
        } catch {}
      }
      async function liveCall(body) {
        const r = await fetch('/acfun_momo/live', {
          method: body ? 'POST' : 'GET',
          headers: body ? { 'content-type': 'application/json' } : undefined,
          body: body ? JSON.stringify(body) : undefined,
        })
        const j = await r.json().catch(() => ({}))
        if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status))
        return j
      }
      async function loadLive() {
        try {
          const j = await liveCall()
          setLiveRows(j.monitors || [])
          setLiveMeta({ checkIntervalSec: j.checkIntervalSec || 60, recordMaxMinutes: j.recordMaxMinutes || 360, outDir: j.outDir || '', recordEnabled: j.recordEnabled !== false })
        } catch (e) { setLiveMsg(String((e && e.message) || e)) }
      }
      async function liveAct(body, okMsg) {
        setLiveBusy(true); setLiveMsg('')
        try {
          const j = await liveCall(body)
          if (j.monitors) setLiveRows(j.monitors)
          if (okMsg) setLiveMsg(okMsg)
        } catch (e) { setLiveMsg(String((e && e.message) || e)) }
        finally { setLiveBusy(false) }
      }
      async function addLive() {
        const uid = String(liveUid || '').trim()
        if (!uid) { setLiveMsg('先填主播 uid'); return }
        await liveAct({ action: 'add', uid, name: String(liveName || '').trim(), autoRecord: liveAutoRecord, notify: liveNotify }, '已加入监控')
        setLiveUid(''); setLiveName('')
      }

      async function loadFsMeta() {
        try {
          const r = await fetch('/acfun_momo/fs')
          const j = await r.json().catch(() => ({}))
          if (j.ok) setFsMeta({ defaultDir: j.defaultDir || '', workDir: j.workDir || '' })
        } catch {}
      }
      async function openPicker(field, mode, path) {
        try {
          const q = new URLSearchParams()
          if (mode) q.set('mode', mode)
          if (path) q.set('path', path)
          const r = await fetch('/acfun_momo/fs' + (q.toString() ? '?' + q.toString() : ''))
          const j = await r.json().catch(() => ({}))
          if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status))
          setPicker(Object.assign({}, j, { field, mode: mode || 'dir' }))
        } catch (e) { setLiveMsg(String((e && e.message) || e)) }
      }
      function pickApply(p) {
        if (picker && picker.field) update(picker.field, p)
        setPicker(null)
      }
      function pathButtons(field, mode, cur) {
        return h('div', { style: { display: 'flex', gap: 8, margin: '2px 0 10px', flexWrap: 'wrap' } },
          h('button', { type: 'button', onClick: () => openPicker(field, mode, cur || ''), style: favSmallBtn }, mode === 'file' ? '选择文件…' : '选择目录…'),
          h('button', { type: 'button', onClick: () => openPicker(field, mode, fsMeta.defaultDir || ''), style: favSmallBtn }, '默认目录'),
          h('button', { type: 'button', onClick: () => openPicker(field, mode, fsMeta.workDir || ''), style: favSmallBtn }, '工作目录'),
        )
      }

      async function loadFavorites() {
        setFavBusy(true); setFavError(''); setFavNote('')
        try {
          const j = await favCall({ action: 'list' })
          setFavRows(j.rows || [])
        } catch (e) {
          setFavError(String((e && e.message) || e))
        } finally {
          setFavBusy(false)
        }
      }

      async function createFolder() {
        const name = favName.trim()
        if (!name) { setFavError('先填名字'); return }
        setFavBusy(true); setFavError(''); setFavNote('')
        try {
          const j = await favCall({ action: 'create', name })
          setFavName('')
          setFavNote('已新建「' + (j.name || name) + '」（folderId ' + j.folderId + '）')
          await loadFavorites()
          setFavNote('已新建「' + (j.name || name) + '」')
        } catch (e) {
          setFavError(String((e && e.message) || e))
        } finally {
          setFavBusy(false)
        }
      }

      async function renameFolder(row) {
        const name = (window.prompt('把「' + row.name + '」改成：', row.name) || '').trim()
        if (!name || name === row.name) return
        setFavBusy(true); setFavError(''); setFavNote('')
        try {
          await favCall({ action: 'rename', folderId: row.folderId, name })
          setFavNote('已改名为「' + name + '」')
          await loadFavorites()
        } catch (e) {
          setFavError(String((e && e.message) || e))
        } finally {
          setFavBusy(false)
        }
      }

      async function deleteFolder(row) {
        if (!window.confirm('删掉收藏夹「' + row.name + '」？里面的视频不会被删。')) return
        setFavBusy(true); setFavError(''); setFavNote('')
        try {
          await favCall({ action: 'delete', folderId: row.folderId })
          setFavNote('已删除「' + row.name + '」')
          await loadFavorites()
        } catch (e) {
          setFavError(String((e && e.message) || e))
        } finally {
          setFavBusy(false)
        }
      }

      async function connectPhone() {
        setPhoneBusy(true)
        setPhoneError('')
        setPhoneInfo(null)
        try {
          const r = await fetch('/acfun_momo/mobile/connect', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: phoneMode, address: phoneAddr.trim() }),
          }).then((x) => x.json())
          if (!r.ok) throw new Error(r.error || '连接失败')
          setPhoneInfo(r.device)
        } catch (e) {
          setPhoneError(String(e && e.message ? e.message : e))
        } finally {
          setPhoneBusy(false)
        }
      }

      async function refreshLogins() {
        const out = {}
        for (const acc of ['self']) {
          try {
            const r = await fetch(API_LOGIN, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'status', account: acc }),
            }).then((x) => x.json())
            out[acc] = r.ok ? r.status : { error: r.error || '读取失败' }
          } catch (e) {
            out[acc] = { error: String(e && e.message ? e.message : e) }
          }
        }
        setLogins(out)
      }

      async function loadPhoneInfo() {
        try {
          const r = await fetch('/acfun_momo/mobile/connect', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'usb' }),
          }).then((x) => x.json())
          if (r.ok && r.device) setPhoneInfo(r.device)
        } catch {
          // 没连手机就安安静静显示未连接
        }
      }

      React.useEffect(() => {
        refreshLogins()
        loadPhoneInfo()
        loadFavorites()
        loadWatch()
        loadLive()
        loadFsMeta()
        loadWakeInfo()
      }, [])

      async function logoutAccount(acc) {
        if (!window.confirm('退出登录？会删掉本地保存的 cookie 和这个账号的配置。')) return
        setQr(null)
        try {
          const r = await fetch(API_LOGIN, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'logout', account: acc }),
          }).then((x) => x.json())
          if (!r.ok) throw new Error(r.error || '退出失败')
          await refreshLogins()
          await refreshSettings()
        } catch (e) {
          setQr({ account: acc, image: '', error: String(e && e.message ? e.message : e) })
        }
      }

      async function startChrome() {
        setChromeMsg('正在尝试启动无头 Chrome…')
        try {
          const r = await fetch('/acfun_momo/chrome/start', { method: 'POST' }).then((x) => x.json())
          if (r.ok) setChromeMsg('Chrome 已起来（CDP 端口 ' + r.port + '），再点扫码登录试试')
          else setChromeMsg('没起来：' + (r.diag || r.error || '未知原因'))
        } catch (e) { setChromeMsg(String((e && e.message) || e)) }
      }

      async function startLogin(acc) {
        setLoginBusy(acc)
        setQr(null)
        try {
          const r = await fetch(API_LOGIN, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'qr_start', account: acc }),
          }).then((x) => x.json())
          if (!r.ok) throw new Error(r.error || '二维码生成失败')
          setQr({ account: acc, image: r.image, error: '' })
          for (let i = 0; i < 60; i++) {
            await new Promise((res) => setTimeout(res, 2000))
            const p2 = await fetch(API_LOGIN, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'qr_poll', account: acc }),
            }).then((x) => x.json())
            if (p2.ok && p2.bound) {
              setQr(null)
              await refreshLogins()
              await refreshSettings()
              if (followAuthor) {
                try {
                  await fetch(API_LOGIN, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ action: 'follow_author', account: acc }),
                  })
                } catch {}
              }
              break
            }
            if (!p2.ok) {
              setQr({ account: acc, image: r.image, error: p2.error || '登录失败' })
              break
            }
          }
        } catch (e) {
          setQr({ account: acc, image: '', error: String(e && e.message ? e.message : e) })
        } finally {
          setLoginBusy('')
        }
      }

      function renderLoginCard(acc, title) {
        const info = logins[acc] || {}
        const isQr = qr && qr.account === acc
        return h(
          'div',
          {
            key: 'login-' + acc,
            style: {
              border: '1px solid color-mix(in srgb, currentColor 14%, transparent)',
              borderRadius: 8,
              padding: 12,
              marginBottom: 10,
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 } },
            info.avatar
              ? h('img', {
                  src: info.avatar,
                  alt: '头像',
                  style: { width: 40, height: 40, borderRadius: '50%', objectFit: 'cover', flex: '0 0 auto' },
                })
              : h('div', {
                  style: {
                    width: 40,
                    height: 40,
                    borderRadius: '50%',
                    background: 'color-mix(in srgb, currentColor 12%, transparent)',
                    flex: '0 0 auto',
                  },
                }),
            h(
              'div',
              { style: { minWidth: 0 } },
              h('div', { style: { fontSize: 13, fontWeight: 600 } }, title),
              h(
                'div',
                { style: { fontSize: 12, opacity: 0.78 } },
                info.bound
                  ? `${info.name || '?'}（uid ${info.uid || '?'}）Lv${info.level ?? '?'}${info.cookieOk ? '' : ' · cookie 已过期'}`
                  : info.error || '未登录',
              ),
            ),
          ),
          info.bound
            ? h(
                'div',
                { style: { fontSize: 12, opacity: 0.78, marginBottom: 8 } },
                `粉丝 ${info.fans ?? '?'} · 关注 ${info.following ?? '?'} · 香蕉 ${info.banana ?? '?'} · 金香蕉 ${info.goldBanana ?? '?'} · AC币 ${info.acoin ?? '?'}`,
              )
            : null,
          info.signature
            ? h('div', { style: { fontSize: 12, opacity: 0.6, marginBottom: 8 } }, info.signature)
            : null,
          h(
            'div',
            { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h(
              'button',
              {
                type: 'button',
                disabled: loginBusy === acc,
                onClick: () => startLogin(acc),
                style: {
                  padding: '6px 14px',
                  borderRadius: 6,
                  border: '1px solid color-mix(in srgb, currentColor 24%, transparent)',
                  background: 'color-mix(in srgb, currentColor 8%, transparent)',
                  color: 'inherit',
                  cursor: loginBusy === acc ? 'default' : 'pointer',
                  fontSize: 12,
                },
              },
              loginBusy === acc ? '等待扫码…' : info.bound && info.cookieOk ? '重新扫码登录' : '扫码登录',
            ),
            h(
              'button',
              {
                type: 'button',
                disabled: loginBusy === acc,
                onClick: () => startChrome(),
                style: {
                  padding: '6px 14px',
                  borderRadius: 6,
                  border: '1px solid color-mix(in srgb, currentColor 24%, transparent)',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: loginBusy === acc ? 'default' : 'pointer',
                  fontSize: 12,
                },
              },
              '启动无头 Chrome',
            ),
            info.bound
              ? h(
                  'button',
                  {
                    type: 'button',
                    disabled: loginBusy === acc,
                    onClick: () => logoutAccount(acc),
                    style: {
                      padding: '6px 14px',
                      borderRadius: 6,
                      border: '1px solid color-mix(in srgb, currentColor 24%, transparent)',
                      background: 'transparent',
                      color: 'inherit',
                      cursor: loginBusy === acc ? 'default' : 'pointer',
                      fontSize: 12,
                    },
                  },
                  '退出登录',
                )
              : null,
          ),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, fontSize: 12, opacity: 0.75 } },
            h('input', {
              type: 'checkbox',
              checked: followAuthor,
              onChange: (e) => setFollowAuthor(e.target.checked),
            }),
            h('span', null, '登录后关注作者 摸摸小鲸鲸（A 站 uid 78402277）'),
          ),
          isQr && qr.image
            ? h('img', {
                src: qr.image,
                alt: '二维码',
                style: { display: 'block', width: 180, height: 180, marginTop: 10, borderRadius: 6 },
              })
            : null,
          isQr && qr.error ? h('div', { style: { color: '#dc2626', fontSize: 12, marginTop: 8 } }, qr.error) : null,
          chromeMsg ? h('div', { style: { color: '#dc2626', fontSize: 12, marginTop: 8, lineHeight: 1.6 } }, chromeMsg) : null,
        )
      }

      async function refreshSettings(force = false) {
        try {
          const r = await fetch(API)
          const d = await r.json()
          if (!d.ok) throw new Error(d.error || '读取配置失败')
          // 有没保存的改动时别把用户正在填的内容冲掉
          if (force || !dirtyRef.current) setSettings(d.settings)
          setError('')
        } catch (e) {
          setError(String(e && e.message ? e.message : e))
        }
      }

      React.useEffect(() => {
        refreshSettings()
      }, [])

      // 每 10 秒自动刷新一次配置和登录状态
      React.useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
          refreshSettings()
          refreshLogins()
          loadLive()
          loadWatch()
        }, 10000)
        return () => clearInterval(timer)
      }, [])

      // 进插件页 / 切回窗口时重新拉一遍：组件不重新挂载时配置会显示旧的
      React.useEffect(() => {
        const refresh = () => {
          if (typeof document === 'undefined' || document.visibilityState === 'visible') {
            refreshSettings()
            refreshLogins()
            loadLive()
            loadWatch()
          }
        }
        window.addEventListener('focus', refresh)
        document.addEventListener('visibilitychange', refresh)
        window.addEventListener('hashchange', refresh)
        window.addEventListener('popstate', refresh)
        return () => {
          window.removeEventListener('focus', refresh)
          document.removeEventListener('visibilitychange', refresh)
          window.removeEventListener('hashchange', refresh)
          window.removeEventListener('popstate', refresh)
        }
      }, [])

      const saveTimerRef = React.useRef(null)
      const pendingRef = React.useRef(null)

      async function flushSave() {
        const payload = pendingRef.current
        if (!payload) return
        pendingRef.current = null
        setSaving(true)
        setError('')
        try {
          const res = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          const data = await res.json()
          if (!data.ok) throw new Error(data.error || '保存失败')
          setNote('已保存')
          // 期间又有新改动就等下一轮，别用旧回包盖掉
          if (!pendingRef.current) {
            dirtyRef.current = false
            setSettings(data.settings)
          }
        } catch (e) {
          setError(String(e && e.message ? e.message : e))
        } finally {
          setSaving(false)
        }
      }

      function scheduleSave(next) {
        pendingRef.current = next
        dirtyRef.current = true
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = null
          flushSave()
        }, 600)
      }

      const update = (path, value) => {
        const next = setIn(settings || {}, path, value)
        setSettings(next)
        scheduleSave(next)
      }

      // 离开页面时把还没落盘的改动送出去
      React.useEffect(() => () => {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
        if (pendingRef.current) flushSave()
      }, [])

      if (!settings) {
        return h('div', { style: { padding: 20, fontSize: 13, opacity: 0.8 } }, error || '读取配置中…')
      }

      return h(
        'div',
        {
          style: {
            padding: '20px 22px 48px',
            maxWidth: 780,
            width: '100%',
            boxSizing: 'border-box',
            margin: '0 auto',
            overflowY: 'auto',
            overscrollBehavior: 'contain',
            height: '100%',
            minHeight: 0,
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 12, marginBottom: 20 } },
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { fontSize: 20, fontWeight: 700, letterSpacing: '-0.01em', lineHeight: 1.3 } }, 'A 站账号'),
            h('div', { style: { fontSize: 12, opacity: 0.62, marginTop: 4, lineHeight: 1.6 } },
              '这些配置直接决定工具怎么跑。改完自动保存；账号用扫码登录，cookie 存插件目录。'),
          ),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 } },
            saving
              ? h('span', { style: { fontSize: 11, padding: '3px 9px', borderRadius: 999, border: '1px solid color-mix(in srgb, #3b82f6 40%, transparent)', color: '#3b82f6', whiteSpace: 'nowrap' } }, '保存中…')
              : note
                ? h('span', { style: { fontSize: 11, padding: '3px 9px', borderRadius: 999, border: '1px solid color-mix(in srgb, #22c55e 40%, transparent)', color: '#22c55e', whiteSpace: 'nowrap' } }, note)
                : null,
            h('button', {
              type: 'button',
              onClick: () => { if (saveTimerRef.current) clearTimeout(saveTimerRef.current); saveTimerRef.current = null; pendingRef.current = null; dirtyRef.current = false; refreshSettings(true); refreshLogins() },
              style: {
                padding: '5px 11px',
                borderRadius: 9,
                border: '1px solid color-mix(in srgb, currentColor 16%, transparent)',
                background: 'color-mix(in srgb, currentColor 5%, transparent)',
                color: 'inherit',
                cursor: 'pointer',
                fontSize: 12,
                whiteSpace: 'nowrap',
              },
            }, '刷新配置'),
          ),
        ),

        h('div', { style: groupStyle },
          h(SectionTitle, null, '账号'),
          renderLoginCard('self', '当前登录账号'),
          h(Field, {
            label: '主人 A 站 uid（只记 id，不用登录）',
            value: settings.accounts?.masterUid,
            onChange: (v) => update('accounts.masterUid', v),
          }),
          h(Field, {
            label: '动作日志路径（相对插件目录，留空不写）',
            value: settings.logPath,
            onChange: (v) => update('logPath', v),
          }),
        ),

        h('div', { style: groupStyle },
          h(SectionTitle, null, '运行方式'),
          h('label', { style: rowStyle },
            h('span', { style: labelStyle }, '跑 A 站时优先'),
            h('select', {
              style: inputStyle,
              value: settings.prefer || 'auto',
              onChange: (e) => update('prefer', e.target.value),
            },
              h('option', { value: 'auto' }, 'auto：手机在线走手机，否则网页'),
              h('option', { value: 'web' }, '优先网页接口'),
              h('option', { value: 'mobile' }, '优先手机 App'),
            ),
          ),
          h(SectionTitle, { style: { marginTop: 20 } }, '操作开关'),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: 8 } },
            Object.entries(FEATURE_LABELS).map(([key, label]) =>
              h(Toggle, {
                key: 'f-' + key,
                checked: (settings.features || {})[key] !== false,
                onChange: (v) => update('features.' + key, v),
                label,
              }),
            ),
          ),
        ),

        h('div', { style: groupStyle },
          h(SectionTitle, null, '签到'),
          h('label', { style: rowStyle },
            h('span', { style: labelStyle }, '签到方式'),
            h('select', {
              style: inputStyle,
              value: settings.signin?.via || 'auto',
              onChange: (e) => update('signin.via', e.target.value),
            },
              h('option', { value: 'auto' }, 'auto：手机在线走 App，否则网页'),
              h('option', { value: 'mobile' }, 'mobile：只走手机 App'),
              h('option', { value: 'web' }, 'web：只走网页接口'),
            ),
          ),
        ),

        h('div', { style: groupStyle },
          h(SectionTitle, null, '评论'),
          h(Field, {
            label: '两条评论最小间隔（秒）',
            type: 'number',
            value: settings.comment?.minGapSeconds,
            onChange: (v) => update('comment.minGapSeconds', Number(v) || 0),
          }),
          h(Field, {
            label: '超过多少天不评论（防挖坟）',
            type: 'number',
            value: settings.comment?.maxAgeDays,
            onChange: (v) => update('comment.maxAgeDays', Number(v) || 0),
          }),
          h(Field, {
            label: '每条根评论最多接几条回复（0 = 不限制）',
            type: 'number',
            value: settings.comment?.maxReplies ?? 10,
            onChange: (v) => update('comment.maxReplies', Number(v) || 0),
          }),
        ),

        h('div', { style: groupStyle },
          h(SectionTitle, null, '回蕉'),
          h('div', { style: { marginBottom: 10 } },
            h(Toggle, {
              checked: settings.bananaReturn?.auto === true,
              onChange: (v) => update('bananaReturn.auto', v),
              label: '自动回蕉（收到礼物自动还，不再叫我会话）',
            }),
          ),
          h('div', { style: { fontSize: 12, opacity: 0.72, margin: '0 0 6px' } }, '回蕉方式（可多选）'),
          h('div', { style: { display: 'flex', gap: 14, flexWrap: 'wrap', marginBottom: 10 } },
            [['moment', '动态'], ['video', '视频'], ['article', '文章']].map(([k, label]) => {
              const cur = Array.isArray(settings.bananaReturn?.autoTypes) ? settings.bananaReturn.autoTypes : ['article', 'video', 'moment']
              return h(Toggle, {
                key: 'bt-' + k,
                checked: cur.includes(k),
                onChange: (v) => {
                  const next = new Set(cur)
                  if (v) next.add(k); else next.delete(k)
                  const out = ['moment', 'video', 'article'].filter((t) => next.has(t))
                  update('bananaReturn.autoTypes', out)
                },
                label,
              })
            }),
          ),
          h(Field, {
            label: '回蕉比例（收到 N 根还 N×比例，结果不满 1 按 1 算）',
            type: 'number',
            value: settings.bananaReturn?.ratio ?? 1,
            onChange: (v) => update('bananaReturn.ratio', Number(v) > 0 ? Number(v) : 1),
          }),
          h(Field, {
            label: '香蕉低于这个数就停止自动回蕉',
            type: 'number',
            value: settings.bananaReturn?.minBanana ?? 100,
            onChange: (v) => update('bananaReturn.minBanana', Math.max(0, Number(v) || 0)),
          }),
        ),

        h('div', { style: groupStyle },
          h(SectionTitle, null, '流程与定时'),
          h('p', { style: { fontSize: 12, opacity: 0.72, margin: '0 0 12px', lineHeight: 1.7 } },
            '这一块管“什么时候干什么”。流程文件（flow.json）是 acfun_flow 直接跑的步骤表；触发规则文件（trigger.json）决定 cron 到点和有事件时什么时候叫醒我；定时计划文件已停用（不再写 proactive-schedule.json）；巡逻状态文件（patrol-state.json）是巡逻记住“上次看过谁”；消息监听定时读消息中心，新动静写进 state 并叫醒我。'),
          h(Field, {
            label: '流程文件（acfun_flow 步骤表，相对插件目录）',
            value: settings.flow?.path,
            onChange: (v) => update('flow.path', v),
            placeholder: 'data/flow.json',
          }),
          pathButtons('flow.path', 'file', settings.flow?.path),
          h(Field, {
            label: '触发规则文件（trigger.json）',
            value: settings.proactive?.rules,
            onChange: (v) => update('proactive.rules', v),
            placeholder: 'trigger.json 路径',
          }),
          pathButtons('proactive.rules', 'file', settings.proactive?.rules),
          h('div', { style: { marginBottom: 10 } },
            h(Toggle, {
              checked: settings.proactive?.enabled !== false,
              onChange: (v) => update('proactive.enabled', v),
              label: '启用定时计划同步',
            }),
          ),
          h('div', { style: { marginBottom: 12 } },
            h(Toggle, {
              checked: settings.proactive?.selfWake !== false,
              onChange: (v) => update('proactive.selfWake', v),
              label: '自己叫醒会话（插件内置）',
            }),
          ),
          h(Field, {
            label: '绑定唤醒会话（session id，留空 = 自动）',
            value: settings.proactive?.sessionId,
            onChange: (v) => update('proactive.sessionId', v),
            placeholder: '留空 = 用 trigger.json 的 target 或最近调用工具的会话',
          }),
          wakeInfo
            ? h('div', { style: { fontSize: 12, opacity: 0.72, margin: '0 0 10px', lineHeight: 1.7 } },
                h('div', null, '当前生效：' + (wakeInfo.effective || '（还没有绑定的会话）')),
                wakeInfo.auto ? h('div', null, '最近调用工具的会话：' + wakeInfo.auto) : null,
                wakeInfo.auto && wakeInfo.auto !== wakeInfo.bound
                  ? h('button', { type: 'button', onClick: bindAutoSession, style: favSmallBtn }, '绑定这个会话')
                  : null,
              )
            : null,
          h(Field, {
            label: '巡逻状态文件（巡逻记住看过哪些通知/评论）',
            value: settings.patrol?.statePath,
            onChange: (v) => update('patrol.statePath', v),
            placeholder: 'data/patrol-state.json',
          }),
          pathButtons('patrol.statePath', 'file', settings.patrol?.statePath),
          h(Field, {
            label: '巡逻：每篇最多读多少条评论',
            type: 'number',
            value: settings.patrol?.limitPerArticle,
            onChange: (v) => update('patrol.limitPerArticle', Number(v) || 20),
          }),
          h('div', { style: { marginBottom: 10 } },
            h(Toggle, {
              checked: settings.patrol?.includeFeeds !== false,
              onChange: (v) => update('patrol.includeFeeds', v),
              label: '巡逻顺便看动态（关注 + 动态区）',
            }),
          ),
          h(Field, {
            label: '巡逻：每种动态取几条',
            type: 'number',
            value: settings.patrol?.feedsLimit,
            onChange: (v) => update('patrol.feedsLimit', Number(v) || 10),
          }),
          h(SectionTitle, { style: { marginTop: 18 } }, '自动举报广告'),
          h('p', { style: { fontSize: 12, opacity: 0.72, margin: '0 0 10px', lineHeight: 1.6 } },
            '后台定时扫：动态区 + 关注动态 + 它们的评论区 + 文章榜/视频榜评论区，匹配广告词（或广告动态下香港 IP 的回复）自动举报。已举报过的记在 data/reported-spam.json，不重复报。'),
          h('div', { style: { marginBottom: 10 } },
            h(Toggle, {
              checked: settings.report?.auto !== false,
              onChange: (v) => update('report.auto', v),
              label: '开启自动举报',
            }),
          ),
          h(Field, {
            label: '夜间（0–4 点）间隔（分钟）',
            type: 'number',
            value: settings.report?.nightIntervalMinutes,
            onChange: (v) => update('report.nightIntervalMinutes', Math.max(1, Number(v) || 10)),
          }),
          h(Field, {
            label: '白天（4–24 点）间隔（分钟）',
            type: 'number',
            value: settings.report?.dayIntervalMinutes,
            onChange: (v) => update('report.dayIntervalMinutes', Math.max(1, Number(v) || 60)),
          }),
          h(Field, {
            label: '每次扫几页动态区',
            type: 'number',
            value: settings.report?.pages,
            onChange: (v) => update('report.pages', Math.max(1, Math.min(10, Number(v) || 1))),
          }),
          h(Field, {
            label: '每页几条',
            type: 'number',
            value: settings.report?.count,
            onChange: (v) => update('report.count', Math.max(1, Math.min(50, Number(v) || 20))),
          }),
          h(Field, {
            label: '关注动态取几条',
            type: 'number',
            value: settings.report?.feedsLimit,
            onChange: (v) => update('report.feedsLimit', Math.max(0, Number(v) || 10)),
          }),
          h(Field, {
            label: '文章榜/视频榜各取几条',
            type: 'number',
            value: settings.report?.rankLimit,
            onChange: (v) => update('report.rankLimit', Math.max(0, Number(v) || 10)),
          }),
          h(Field, {
            label: '每条内容最多扫几条评论（0 = 不限）',
            type: 'number',
            value: settings.report?.commentMax,
            onChange: (v) => update('report.commentMax', Math.max(0, Number(v) || 0)),
          }),
          h('div', { style: { marginBottom: 10 } },
            h(Toggle, {
              checked: settings.report?.scanComments !== false,
              onChange: (v) => update('report.scanComments', v),
              label: '顺带扫评论区里的广告',
            }),
          ),
          h('div', { style: { fontWeight: 600, margin: '14px 0 6px' } }, '广告号名单（uid）'),
          h('p', { style: { fontSize: 12, opacity: 0.72, margin: '0 0 10px', lineHeight: 1.6 } },
            'GitHub 仓里的广告号 uid 名单：插件启用和登录时拉一次；登录/发评论时对比当前账号 uid，命中就禁用；每天 23 点把本地新增推回仓。'),
          h(Field, {
            label: '名单仓（owner/repo）',
            value: settings.adList?.repo,
            onChange: (v) => update('adList.repo', v),
          }),
          h(Field, {
            label: '每天推回时间（小时 0-23）',
            type: 'number',
            value: settings.adList?.pushHour,
            onChange: (v) => update('adList.pushHour', Math.max(0, Math.min(23, Number(v) || 23))),
          }),
          h(SectionTitle, { style: { marginTop: 18 } }, '消息监听'),
          h('p', { style: { fontSize: 12, opacity: 0.72, margin: '0 0 10px', lineHeight: 1.6 } },
            '每轮读一次消息中心的 评论 / 赞 / @我的 / 礼物 / 站内公告 / 系统通知（私信单独一轮）；新条目写进 data/watch-state.json，并叫醒我。'),
          h('div', { style: { marginBottom: 10 } },
            h(Toggle, {
              checked: settings.watch?.enabled === true,
              onChange: (v) => update('watch.enabled', v),
              label: '开启监听',
            }),
          ),
          h(Field, {
            label: '监听间隔（秒，至少 60）',
            type: 'number',
            value: settings.watch?.intervalSec,
            onChange: (v) => update('watch.intervalSec', Math.max(60, Number(v) || 300)),
          }),
          h(Field, {
            label: '评论攒几条才推送',
            type: 'number',
            value: settings.watch?.commentBatch,
            onChange: (v) => update('watch.commentBatch', Math.max(1, Number(v) || 3)),
          }),
          h(Field, {
            label: '消息最多攒多少分钟就推',
            type: 'number',
            value: settings.watch?.maxWaitMinutes,
            onChange: (v) => update('watch.maxWaitMinutes', Math.max(1, Number(v) || 120)),
          }),
          h(Field, {
            label: '每轮空闲看几条稿件',
            type: 'number',
            value: settings.watch?.idlePickCount,
            onChange: (v) => update('watch.idlePickCount', Math.max(1, Number(v) || 3)),
          }),
          h('div', { style: { fontWeight: 600, margin: '14px 0 6px' } }, '白天提醒'),
          h('div', { style: { marginBottom: 10 } },
            h(Toggle, {
              checked: settings.watch?.day?.enabled !== false,
              onChange: (v) => update('watch.day.enabled', v),
              label: '白天开启提醒',
            }),
          ),
          h(Field, {
            label: '白天提醒间隔（分钟）',
            type: 'number',
            value: settings.watch?.day?.idleMinutes,
            onChange: (v) => update('watch.day.idleMinutes', Math.max(1, Number(v) || 240)),
          }),
          h(Field, {
            label: '白天时段开始小时（0-23）',
            type: 'number',
            value: settings.watch?.day?.startHour,
            onChange: (v) => update('watch.day.startHour', Math.min(23, Math.max(0, Number(v) || 0))),
          }),
          h(Field, {
            label: '白天时段结束小时（0-24，不含）',
            type: 'number',
            value: settings.watch?.day?.endHour,
            onChange: (v) => update('watch.day.endHour', Math.min(24, Math.max(0, Number(v) || 20))),
          }),
          h(Field, {
            label: '白天提醒文案（留空用默认）',
            value: settings.watch?.day?.prompt,
            onChange: (v) => update('watch.day.prompt', v),
          }),
          h('div', { style: { fontWeight: 600, margin: '14px 0 6px' } }, '晚上提醒'),
          h('div', { style: { marginBottom: 10 } },
            h(Toggle, {
              checked: settings.watch?.night?.enabled !== false,
              onChange: (v) => update('watch.night.enabled', v),
              label: '晚上开启提醒（时段可跨午夜）',
            }),
          ),
          h(Field, {
            label: '晚上提醒间隔（分钟）',
            type: 'number',
            value: settings.watch?.night?.idleMinutes,
            onChange: (v) => update('watch.night.idleMinutes', Math.max(1, Number(v) || 60)),
          }),
          h(Field, {
            label: '晚上时段开始小时（0-23）',
            type: 'number',
            value: settings.watch?.night?.startHour,
            onChange: (v) => update('watch.night.startHour', Math.min(23, Math.max(0, Number(v) || 20))),
          }),
          h(Field, {
            label: '晚上时段结束小时（0-24，不含）',
            type: 'number',
            value: settings.watch?.night?.endHour,
            onChange: (v) => update('watch.night.endHour', Math.min(24, Math.max(0, Number(v) || 8))),
          }),
          h(Field, {
            label: '晚上提醒文案（留空用默认）',
            value: settings.watch?.night?.prompt,
            onChange: (v) => update('watch.night.prompt', v),
          }),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h('button', { type: 'button', disabled: watchBusy, onClick: watchOnce, style: favBtnStyle }, '立刻查一次'),
            h('button', { type: 'button', disabled: watchBusy, onClick: loadWatch, style: favBtnStyle }, '刷新状态'),
          ),
          watchState
            ? h('div', { style: { fontSize: 12, opacity: 0.82, marginTop: 10, lineHeight: 1.8 } },
                h('div', null, '状态：' + (watchState.enabled ? '开着' : '关着') + ' · 间隔 ' + watchState.intervalSec + ' 秒'),
                h('div', { style: { opacity: 0.7 } },
                  '上次检查：' + (watchState.at ? new Date(watchState.at).toLocaleString() : '还没跑过')),
                watchState.newComments && watchState.newComments.length
                  ? h('div', null, '上次发现新动静 ' + watchState.totalNew + ' 条：',
                      h('div', { style: { paddingLeft: 12, opacity: 0.85 } },
                        watchState.newComments.map((f, i) =>
                          h('div', { key: i }, '· ' + (f.detail || ('《' + String(f.title || '无标题').slice(0, 24) + '》+' + (f.delta || 1))))
                        )
                      ))
                  : h('div', { style: { opacity: 0.7 } }, '上次没发现新动静'),
              )
            : h('div', { style: { fontSize: 12, opacity: 0.6, marginTop: 10 } }, '点「刷新状态」看监听情况'),
          watchMsg ? h('div', { style: { fontSize: 12, color: '#dc2626', marginTop: 8 } }, watchMsg) : null,
        ),

        h('div', { style: groupStyle },
          h(SectionTitle, null, '直播监控'),
          h('p', { style: { fontSize: 12, opacity: 0.72, margin: '0 0 10px', lineHeight: 1.6 } },
            '盯着直播间：开播提醒 / 自动录制 / 下播提醒。检查间隔 ' + liveMeta.checkIntervalSec + ' 秒，录制最长 ' + liveMeta.recordMaxMinutes + ' 分钟，输出 ' + (liveMeta.outDir || 'data/recordings') + '。录制总开关：' + (liveMeta.recordEnabled === false ? '关' : '开') + '。'),
          h(Field, {
            label: '录制最长多少分钟（到点自动停）',
            type: 'number',
            value: settings.live?.recordMaxMinutes,
            onChange: (v) => update('live.recordMaxMinutes', Math.max(1, Number(v) || 360)),
          }),
          h(Field, {
            label: '录制输出目录（空 = data/recordings）',
            value: settings.live?.outDir,
            onChange: (v) => update('live.outDir', v),
            placeholder: '绝对路径，留空 = 插件 data/recordings',
          }),
          pathButtons('live.outDir', 'dir', settings.live?.outDir || ''),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, marginBottom: 12, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: settings.live?.recordEnabled !== false, onChange: (e) => update('live.recordEnabled', e.target.checked) }),
            '录制总开关（关了所有监控都不自动录，在录的也会停）'),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 } },
            h('input', { style: Object.assign({}, inputStyle, { width: 170 }), value: liveUid, placeholder: '主播 uid 或直播间链接', onChange: (e) => setLiveUid(e.target.value) }),
            h('input', { style: Object.assign({}, inputStyle, { width: 140 }), value: liveName, placeholder: '名字（可空）', onChange: (e) => setLiveName(e.target.value) }),
            h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 } },
              h('input', { type: 'checkbox', checked: liveAutoRecord, onChange: (e) => setLiveAutoRecord(e.target.checked) }), '开播自动录制'),
            h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 } },
              h('input', { type: 'checkbox', checked: liveNotify, onChange: (e) => setLiveNotify(e.target.checked) }), '开播/下播提醒'),
            h('button', { type: 'button', disabled: liveBusy, onClick: addLive, style: favBtnStyle }, '加入监控'),
            h('button', { type: 'button', disabled: liveBusy, onClick: () => liveAct({ action: 'check' }, '检查完成'), style: favBtnStyle }, liveBusy ? '…' : '立刻检查'),
          ),
          liveMsg ? h('div', { style: { fontSize: 12, color: '#dc2626', marginBottom: 8 } }, liveMsg) : null,
          liveRows && liveRows.length
            ? h('div', null, liveRows.map((m) =>
                h('div', { key: m.uid, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0', borderTop: '1px solid color-mix(in srgb, currentColor 10%, transparent)', flexWrap: 'wrap' } },
                  h('span', { style: { flex: 1, minWidth: 200, fontSize: 13 } },
                    'uid ' + m.uid + '：' + (m.name || '?') + ' · ' + (m.live ? '直播中' + (m.title ? '《' + m.title + '》' : '') : '未开播') + (m.recording ? ' · 录制中' : '') + (m.viewers ? ' · 在线 ' + m.viewers : '') + ' · ' + (m.notify ? '开播提醒' : '不提醒') + (m.autoRecord ? ' / 自动录制' : '')),
                  h('button', { type: 'button', disabled: liveBusy, onClick: () => liveAct({ action: 'record', uid: m.uid, autoRecord: !m.autoRecord }, m.autoRecord ? '已关闭该监控的自动录制' : '已开启该监控的自动录制'), style: favSmallBtn }, m.autoRecord ? '关录制' : '开录制'),
                  h('button', { type: 'button', disabled: liveBusy, onClick: () => liveAct({ action: 'remove', uid: m.uid }, '已移除'), style: favSmallBtn }, '移除'),
                ),
              ))
            : h('div', { style: { fontSize: 12, opacity: 0.6 } }, '还没有监控的直播间'),
        ),

        h('div', { style: groupStyle },
          h(SectionTitle, null, '收藏夹'),
          h('p', { style: { fontSize: 12, opacity: 0.72, margin: '0 0 10px', lineHeight: 1.6 } },
            '网页端就能增删改（不用开 App）。视频收藏默认进第一个夹子；也可以在配置 favorite.folderId 指定。'),
          h(Field, {
            label: '默认收藏夹 id（留空 = 第一个夹子）',
            value: settings.favorite?.folderId,
            onChange: (v) => update('favorite.folderId', v),
            placeholder: '文件夹 id',
          }),
          h('div', { style: { display: 'flex', gap: 8, marginBottom: 10 } },
            h('input', {
              style: Object.assign({}, inputStyle, { flex: 1 }),
              value: favName,
              placeholder: '新收藏夹名称（1-40 字）',
              onChange: (e) => setFavName(e.target.value),
            }),
            h('button', { type: 'button', disabled: favBusy, onClick: createFolder, style: favBtnStyle }, favBusy ? '…' : '新建'),
            h('button', { type: 'button', disabled: favBusy, onClick: loadFavorites, style: favBtnStyle }, favRows ? '刷新' : '读取'),
          ),
          favRows
            ? (favRows.length
                ? h('div', null, favRows.map((row) =>
                    h('div', {
                      key: row.folderId,
                      style: {
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: '6px 0',
                        borderTop: '1px solid color-mix(in srgb, currentColor 10%, transparent)',
                      },
                    },
                      h('span', { style: { flex: 1, fontSize: 13 } }, row.name + '（' + (row.resourceCount || 0) + ' 个）'),
                      h('button', { type: 'button', disabled: favBusy, onClick: () => renameFolder(row), style: favSmallBtn }, '改名'),
                      h('button', { type: 'button', disabled: favBusy, onClick: () => deleteFolder(row), style: favSmallBtn }, '删除'),
                    ),
                  ))
                : h('div', { style: { fontSize: 12, opacity: 0.6 } }, '还没有收藏夹'))
            : h('div', { style: { fontSize: 12, opacity: 0.6 } }, '加载中…'),
          favNote ? h('div', { style: { fontSize: 12, opacity: 0.78, marginTop: 8 } }, favNote) : null,
          favError ? h('div', { style: { color: '#dc2626', fontSize: 12, marginTop: 8 } }, favError) : null,
        ),

        picker
          ? h('div', { style: { position: 'fixed', right: 24, bottom: 24, width: 420, maxWidth: '90vw', maxHeight: '70vh', overflow: 'auto', background: 'var(--background, Canvas)', border: '1px solid color-mix(in srgb, currentColor 25%, transparent)', borderRadius: 10, padding: 14, zIndex: 9999, boxShadow: '0 10px 30px rgba(0,0,0,.35)' } },
              h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 4 } }, (picker.mode === 'file' ? '选择文件' : '选择目录') + '（服务器上的路径）'),
              h('div', { style: { fontSize: 12, opacity: 0.8, marginBottom: 8, wordBreak: 'break-all' } }, picker.path),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
                h('button', { type: 'button', onClick: () => openPicker(picker.field, picker.mode, picker.parent), style: favSmallBtn }, '上一级'),
                h('button', { type: 'button', onClick: () => openPicker(picker.field, picker.mode, picker.defaultDir), style: favSmallBtn }, '默认目录'),
                h('button', { type: 'button', onClick: () => openPicker(picker.field, picker.mode, picker.workDir), style: favSmallBtn }, '工作目录'),
                h('button', { type: 'button', onClick: () => setPicker(null), style: favSmallBtn }, '关闭'),
              ),
              picker.error ? h('div', { style: { fontSize: 12, color: '#dc2626', marginBottom: 6 } }, picker.error) : null,
              h('div', { style: { maxHeight: 240, overflow: 'auto', fontSize: 13 } },
                (picker.dirs || []).map((d) => h('div', { key: d.path, style: { padding: '3px 0', cursor: 'pointer' }, onClick: () => openPicker(picker.field, picker.mode, d.path) }, '📁 ' + d.name)),
                (picker.mode === 'file' ? (picker.files || []) : []).map((f) => h('div', { key: f.path, style: { padding: '3px 0', cursor: 'pointer' }, onClick: () => pickApply(f.path) }, '📄 ' + f.name)),
                (!(picker.dirs || []).length && !(picker.mode === 'file' && (picker.files || []).length)) ? h('div', { style: { opacity: 0.6 } }, '（空目录）') : null,
              ),
              picker.mode === 'dir'
                ? h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
                    h('button', { type: 'button', onClick: () => pickApply(picker.path), style: favBtnStyle }, '用这个目录'),
                  )
                : null,
            )
          : null,
        error ? h('div', { style: { fontSize: 12, color: '#dc2626' } }, error) : null,

      )
    }

    function Icon({ size = 24, active }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 64 64', 'aria-hidden': true, style: { display: 'block' } },
        h('circle', { cx: 32, cy: 32, r: 30, fill: active ? '#2563eb' : '#1f2937' }),
        h('path', {
          d: 'M12 38c0-8 6.8-14 15.2-14 5.2 0 9.6 2.4 12.4 6.2l5.4-3.6-1.4 7.4c.8 1.7 1.2 3.6 1.2 5.6 0 1.1-.9 1.8-2 1.8H19.4C15.4 41.4 12 40.2 12 38Z',
          fill: '#7dd3fc',
        }),
        h('circle', { cx: 36, cy: 32, r: 2, fill: '#0f172a' }),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 设置页
        ctx.slots.inject('settings.plugins.tab', () =>
          ctx.slots.register(
            {
              name: 'settings.plugins.tab',
              id: 'acfun_momo',
              order: 80,
              label: 'A站摸摸',
            },
            Panel,
          ),
        )
        // 左侧栏图标 → 打开主面板
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: 'acfun_momo',
              order: 50,
              label: 'A站摸摸',
            },
            Icon,
          ),
        )
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: 'acfun_momo' }, Panel),
        )
      },
    }
  },
})
