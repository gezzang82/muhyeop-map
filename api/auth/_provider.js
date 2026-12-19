// OAuth 프로필 이미지 URL 정규화: http→https(앱/https 사이트 mixed-content 차단 방지), 공백 제거.
// 기본(디폴트) 프로필 이미지는 빈 값으로(우리 기본 캐릭터가 더 나음).
function normOauthImg(url) {
  let s = String(url || '').trim();
  if (!s) return '';
  s = s.replace(/^http:\/\//i, 'https://');
  // 네이버 기본 프로필 이미지
  if (/\/img_profile\.png$/i.test(s)) return '';
  return /^https:\/\//i.test(s) ? s : '';
}

const PROVIDERS = {
  kakao: {
    authorizeUrl: 'https://kauth.kakao.com/oauth/authorize',
    tokenUrl: 'https://kauth.kakao.com/oauth/token',
    profileUrl: 'https://kapi.kakao.com/v2/user/me',
    clientId: () => process.env.KAKAO_CLIENT_ID,
    clientSecret: () => process.env.KAKAO_CLIENT_SECRET,
    parseProfile: (json) => {
      const prof = json.kakao_account?.profile || {};
      // is_default_image=true면 카카오 기본이미지라 가져오지 않음(동의항목 '프로필 사진' 필요)
      const img = prof.is_default_image ? '' : normOauthImg(prof.profile_image_url);
      return {
        providerUserId: String(json.id),
        nickname: prof.nickname || '',
        email: json.kakao_account?.email || '',
        profileImage: img
      };
    }
  },
  naver: {
    authorizeUrl: 'https://nid.naver.com/oauth2.0/authorize',
    tokenUrl: 'https://nid.naver.com/oauth2.0/token',
    profileUrl: 'https://openapi.naver.com/v1/nid/me',
    clientId: () => process.env.NAVER_CLIENT_ID,
    clientSecret: () => process.env.NAVER_CLIENT_SECRET,
    parseProfile: (json) => ({
      providerUserId: json.response?.id,
      nickname: json.response?.nickname || '',
      email: json.response?.email || '',
      // 동의항목 '프로필 사진' 필요. 기본이미지는 normOauthImg가 빈 값 처리.
      profileImage: normOauthImg(json.response?.profile_image)
    })
  }
};

function getProvider(name) {
  const p = PROVIDERS[name];
  if (!p) throw new Error(`지원하지 않는 provider: ${name}`);
  return p;
}

module.exports = { getProvider };
