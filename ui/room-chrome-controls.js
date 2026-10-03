const COPY = Object.freeze({
  en: Object.freeze({
    menu: 'Room menu', closeMenu: 'Close room menu', room: 'Room', roomDetails: 'Room details',
    listeners: 'listeners', listener: 'listener', noListeners: 'No listeners online',
    fullListeners: 'View all members', voiceChat: 'Voice and chat', closeVoice: 'Close voice and chat',
    chat: 'Chat', unread: 'unread', microphoneRoles: 'Microphone roles',
    roleCapacity: (count, limit) => `${count} of ${limit} microphone roles`,
    liveOnly: 'Live in this connection only. Messages are not stored.',
    inviteToMic: 'Invite to mic', removeMic: 'Remove mic', commentsOn: 'Comments on', commentsOff: 'Comments off',
    voiceUnavailable: 'Voice unavailable', textAvailable: 'Text chat remains available.',
    platformVoice: 'Platform voice', platformDetail: 'This platform owns voice. WorldDream LiveKit is not active here.',
    textOnly: 'Text only here', textOnlyDetail: 'This surface cannot run room audio. Open the room in a browser to listen or speak.',
    authorizing: 'Authorizing voice', authorizingDetail: 'Requesting short-lived room access…',
    connecting: 'Connecting voice', connectingDetail: 'Joining room audio…',
    recovering: 'Recovering voice', recoveringDetail: 'Text chat remains connected.',
    degraded: 'Voice interrupted', degradedDetail: 'Retry voice when you are ready.',
    notConnected: 'Voice not connected', notConnectedDetail: 'Text chat remains available.',
    microphoneOn: 'Microphone on', microphoneOnDetail: 'You can speak. Room audio remains live.',
    microphoneDenied: 'Microphone blocked', microphoneDeniedDetail: 'Listening still works. Change browser permission to speak.',
    microphoneOff: 'Microphone off', microphoneOffDetail: 'Muted. Turn your microphone on when you want to speak.',
    playbackBlocked: 'Tap to hear voice', playbackBlockedDetail: 'Your browser paused remote audio.',
    listening: 'Listening', listeningDetail: (count) => `${count} remote audio ${count === 1 ? 'track' : 'tracks'}.`,
    voiceReady: 'Voice ready', voiceReadyDetail: 'Connected. No remote audio is active yet.',
    openBrowser: 'Open voice in browser', retry: 'Retry voice', enablePlayback: 'Tap to hear voice',
    turnMicOn: 'Turn microphone on', turnMicOff: 'Turn microphone off', openVoice: 'Open voice panel',
  }),
  zh: Object.freeze({
    menu: '房间菜单', closeMenu: '关闭房间菜单', room: '房间', roomDetails: '房间详情',
    listeners: '位听众', listener: '位听众', noListeners: '暂无在线听众',
    fullListeners: '查看全部成员', voiceChat: '语音与聊天', closeVoice: '关闭语音与聊天',
    chat: '聊天', unread: '条未读', microphoneRoles: '麦位',
    roleCapacity: (count, limit) => `${count} / ${limit} 麦位`,
    liveOnly: '仅当前连接实时可见，消息不存储。',
    inviteToMic: '邀请上麦', removeMic: '移出麦位', commentsOn: '弹幕开', commentsOff: '弹幕关',
    voiceUnavailable: '语音不可用', textAvailable: '文字聊天仍可用。',
    platformVoice: '平台语音', platformDetail: '语音由当前平台接管，此处未运行 WorldDream LiveKit。',
    textOnly: '仅文字模式', textOnlyDetail: '当前页面无法运行房间音频，请在浏览器中打开。',
    authorizing: '正在授权语音', authorizingDetail: '正在申请短期房间权限…',
    connecting: '正在连接语音', connectingDetail: '正在加入房间音频…',
    recovering: '正在恢复语音', recoveringDetail: '文字聊天仍已连接。',
    degraded: '语音已中断', degradedDetail: '可在准备好后重试，聊天和游戏不受影响。',
    notConnected: '语音未连接', notConnectedDetail: '文字聊天仍可用。',
    microphoneOn: '麦克风已开', microphoneOnDetail: '你可以说话，房间音频保持实时。',
    microphoneDenied: '麦克风被拒绝', microphoneDeniedDetail: '仍可收听；需在浏览器权限中允许才能说话。',
    microphoneOff: '麦克风已关', microphoneOffDetail: '当前静音，需说话时再打开。',
    playbackBlocked: '点击收听', playbackBlockedDetail: '浏览器暂停了远程音频播放。',
    listening: '正在收听', listeningDetail: (count) => `当前 ${count} 路远程音频。`,
    voiceReady: '语音就绪', voiceReadyDetail: '已连接，当前没有远程音频。',
    openBrowser: '在浏览器中打开语音', retry: '重试语音', enablePlayback: '点击收听',
    turnMicOn: '打开麦克风', turnMicOff: '关闭麦克风', openVoice: '打开语音面板',
  }),
  ja: Object.freeze({
    menu: 'ルームメニュー', closeMenu: 'ルームメニューを閉じる', room: 'ルーム', roomDetails: 'ルーム詳細',
    listeners: '人のリスナー', listener: '人のリスナー', noListeners: 'オンラインのリスナーはいません',
    fullListeners: 'メンバー全員を表示', voiceChat: 'ボイスとチャット', closeVoice: 'ボイスとチャットを閉じる',
    chat: 'チャット', unread: '件の未読', microphoneRoles: 'マイク枠',
    roleCapacity: (count, limit) => `マイク枠 ${count} / ${limit}`,
    liveOnly: 'この接続中だけ表示され、メッセージは保存されません。',
    inviteToMic: 'マイクに招待', removeMic: 'マイクから外す', commentsOn: '弾幕オン', commentsOff: '弾幕オフ',
    voiceUnavailable: 'ボイス利用不可', textAvailable: 'テキストチャットは利用できます。',
    platformVoice: 'プラットフォームボイス', platformDetail: 'ボイスはこのプラットフォームが管理し、WorldDream LiveKit は動作していません。',
    textOnly: 'テキストのみ', textOnlyDetail: 'この画面ではルーム音声を使えません。ブラウザーで開いてください。',
    authorizing: 'ボイス認証中', authorizingDetail: '短期ルーム権限を要求中…',
    connecting: 'ボイス接続中', connectingDetail: 'ルーム音声に参加中…',
    recovering: 'ボイス復旧中', recoveringDetail: 'テキストチャットは接続済みです。',
    degraded: 'ボイス中断', degradedDetail: '準備ができたら再試行できます。',
    notConnected: 'ボイス未接続', notConnectedDetail: 'テキストチャットは利用できます。',
    microphoneOn: 'マイクオン', microphoneOnDetail: '話すことができ、ルーム音声はライブです。',
    microphoneDenied: 'マイクが拒否されました', microphoneDeniedDetail: '聴くことはできます。話すにはブラウザーの許可が必要です。',
    microphoneOff: 'マイクオフ', microphoneOffDetail: 'ミュート中です。話すときにオンにしてください。',
    playbackBlocked: 'タップして聴く', playbackBlockedDetail: 'ブラウザーがリモート音声を一時停止しています。',
    listening: '聴いています', listeningDetail: (count) => `リモート音声 ${count} トラック。`,
    voiceReady: 'ボイス準備完了', voiceReadyDetail: '接続済み。現在リモート音声はありません。',
    openBrowser: 'ブラウザーでボイスを開く', retry: 'ボイスを再試行', enablePlayback: 'タップして聴く',
    turnMicOn: 'マイクをオン', turnMicOff: 'マイクをオフ', openVoice: 'ボイスパネルを開く',
  }),
});

export function roomChromeLanguage(search = '', fallback = 'en') {
  let candidate = '';
  try { candidate = new URLSearchParams(search).get('lang') || ''; } catch {}
  candidate ||= String(fallback || '').toLowerCase();
  if (candidate.startsWith('zh')) return 'zh';
  if (candidate.startsWith('ja')) return 'ja';
  return 'en';
}

export function roomChromeCopy(language = 'en') {
  return COPY[roomChromeLanguage('', language)];
}

export function roomListeners(snapshot) {
  return (snapshot?.room?.members || []).filter(
    (member) => member?.online === true && member?.micRole !== true,
  );
}

export function roomVoicePresentation(state, mode = 'webrtc', language = 'en') {
  const t = roomChromeCopy(language);
  if (mode === 'platform') return { label: t.platformVoice, detail: t.platformDetail, action: 'handoff', actionLabel: t.openBrowser };
  if (mode !== 'webrtc') return { label: t.textOnly, detail: t.textOnlyDetail, action: 'handoff', actionLabel: t.openBrowser };
  if (!state) return { label: t.voiceUnavailable, detail: t.textAvailable, action: 'open', actionLabel: t.openVoice };
  if (state.connection === 'authorizing') return { label: t.authorizing, detail: t.authorizingDetail, action: 'open', actionLabel: t.openVoice };
  if (state.connection === 'connecting') return { label: t.connecting, detail: t.connectingDetail, action: 'open', actionLabel: t.openVoice };
  if (state.connection === 'recovering') return { label: t.recovering, detail: t.recoveringDetail, action: 'open', actionLabel: t.openVoice };
  if (state.connection === 'degraded') return { label: t.degraded, detail: t.degradedDetail, action: 'retry', actionLabel: t.retry };
  if (state.connection === 'idle') return { label: t.notConnected, detail: t.notConnectedDetail, action: 'retry', actionLabel: t.retry };
  if (state.connection !== 'connected') return { label: t.notConnected, detail: t.notConnectedDetail, action: 'open', actionLabel: t.openVoice };
  if (state.microphone === 'on') return { label: t.microphoneOn, detail: t.microphoneOnDetail, action: 'microphone-off', actionLabel: t.turnMicOff };
  if (state.microphone === 'denied') return { label: t.microphoneDenied, detail: t.microphoneDeniedDetail, action: 'open', actionLabel: t.openVoice };
  if (state.playback === 'blocked') return { label: t.playbackBlocked, detail: t.playbackBlockedDetail, action: 'playback', actionLabel: t.enablePlayback };
  if (state.canPublish && state.microphone === 'off') return { label: t.microphoneOff, detail: t.microphoneOffDetail, action: 'microphone-on', actionLabel: t.turnMicOn };
  if (state.receivingAudio) return { label: t.listening, detail: t.listeningDetail(state.remoteAudioTracks || 0), action: 'open', actionLabel: t.openVoice };
  return { label: t.voiceReady, detail: t.voiceReadyDetail, action: 'open', actionLabel: t.openVoice };
}
