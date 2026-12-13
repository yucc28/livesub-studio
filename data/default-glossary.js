/* ==========================================================================
   LiveSub Studio v3.0 - Static Data Layer (Glossary, Simulation & VOD Demo)
   ========================================================================== */
window.LIVESUB_DATA = {
  // 留空會自動探測同網域 Worker (/api/health)；若前端架在 GitHub Pages，可填入 Cloudflare Worker 網址
  DEFAULT_BACKEND_URL: 'https://livesub-studio.yucc28.workers.dev',

  DEFAULT_GLOSSARY: [
    { id: 'g_baekhyun', src: '백현', tgt: '伯賢', source: '백현', target: '伯賢', enabled: true, updatedAt: 1733990400000 },
    { id: 'g_eri', src: '에리', tgt: '愛麗', source: '에리', target: '愛麗', enabled: true, updatedAt: 1733990400000 },
    { id: 'g_fromm', src: '프롬', tgt: 'fromm', source: '프롬', target: 'fromm', enabled: true, updatedAt: 1733990400000 },
    { id: 'g_spo', src: '스포', tgt: '劇透', source: '스포', target: '劇透', enabled: true, updatedAt: 1733990400000 },
    { id: 'g_enc', src: '앙콘', tgt: '安可場', source: '앙콘', target: '安可場', enabled: true, updatedAt: 1733990400000 }
  ],

  SIM_LINES: {
    AUTO: [
      { original: '에리들 안녕! Today is a really special fromm live.', translated: '愛麗們安妞！今天是很特別的一場 fromm 直播呢。' },
      { silence: true },
      { original: '다음 앙콘 준비하느라 毎日練習室にいました。', translated: '為了準備下次的安可場，每天都待在練習室裡。' },
      { original: '아 이거 스포하면 안 되는데 백현이가 진짜 열심히 준비했거든요!', translated: '啊這個不能劇透的說，伯賢真的很認真準備了！' }
    ],
    KO: [
      { original: '에리들 안녕! 오늘 프롬 라이브 오랜만에 켰어요.', translated: '愛麗們安妞！今天久違地開了 fromm 直播呢。' },
      { silence: true },
      { original: '다음 앙콘 준비하느라 요즘 연습실에 계속 있었어요.', translated: '最近為了準備下次的安可場，一直待在練習室裡。' },
      { original: '아 이거 스포하면 안 되는데… 백현이가 진짜 열심히 준비했거든요!', translated: '啊這個不能劇透的說…伯賢真的很認真準備了！' },
      { silence: true },
      { original: '오늘도 고생 많았고, 밥 꼭 챙겨 먹어요 에리들!', translated: '今天也辛苦了，愛麗們一定要記得按時吃飯喔！' }
    ],
    JA: [
      { original: 'みんなこんばんは！今日も一日お疲れ様でした。', translated: '大家晚安！今天一整天也都辛苦囉。' },
      { silence: true },
      { original: '次のアンコール公演に向けて、特別なステージを準備しています！', translated: '為了下次的安可場演出，我們正在準備特別舞台！' }
    ],
    EN: [
      { original: 'Hey everyone, thank you so much for joining this surprise live!', translated: '嗨大家，非常感謝你們點進這場突襲直播！' },
      { silence: true },
      { original: 'I cannot give any more spoilers right now, or my manager will stop me!', translated: '我現在不能再劇透了，不然經紀人會阻止我的！' }
    ]
  },

  VOD_DEMO: [
    { id: 'demo_0', sourceSec: 0, endSec: 7, timestamp: '00:00', original: '어, 들어왔나? 에리들 소리 잘 들려요?', translated: '呃，進來了嗎？愛麗們聲音聽得清楚嗎？', starred: false, mode: 'vod' },
    { id: 'demo_1', sourceSec: 7, endSec: 15, timestamp: '00:07', original: '오늘 스케줄 끝나고 숙소 오자마자 프롬 켰어요.', translated: '今天行程結束一回到宿舍就打開 fromm 了。', starred: false, mode: 'vod' },
    { id: 'demo_2', sourceSec: 15, endSec: 24, timestamp: '00:15', original: '아까 올린 사진 눈치챈 사람? 사실 앙콘 스포였어요 하하.', translated: '剛才發的照片有人發現嗎？其實是安可場的劇透喔哈哈。', starred: false, mode: 'vod' },
    { id: 'demo_3', sourceSec: 24, endSec: 32, timestamp: '00:24', original: '내일도 백현이 생각하면서 힘내고 잘 자요!', translated: '明天也要想著伯賢加油喔，晚安！', starred: false, mode: 'vod' }
  ]
};
