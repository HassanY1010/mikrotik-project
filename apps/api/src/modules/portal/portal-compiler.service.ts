import { Injectable } from '@nestjs/common';
import {
  HotspotPortalConfig,
  HotspotPortalLoginMethod,
} from '@mikrotik-saas/shared-types';

export interface CompiledPortalFiles {
  loginHtml: string;
  statusHtml: string;
  files: Array<{ name: string; content: string }>;
}

@Injectable()
export class PortalCompilerService {

  /**
   * Escapes dangerous characters to prevent HTML/XSS injection.
   */
  sanitizeText(input?: string | null): string {
    if (!input) return '';
    return input
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  /**
   * Sanitizes custom CSS to prevent CSS injection, external script loading, or expressions.
   * Also neutralizes declarations that would hide the core authentication UI
   * (username/password inputs, their labels/groups, the form, the card or the
   * submit button) when the rule selector targets those elements or a
   * blanket selector (div/body/html/*). Hiding declarations in rules that only
   * target decorative elements are left untouched.
   */
  sanitizeCss(css?: string | null): string {
    if (!css) return '';
    const cleaned = css
      .replace(/expression\s*\(.*?\)/gi, '')
      .replace(/javascript\s*:/gi, '')
      .replace(/behavior\s*:/gi, '')
      .replace(/@import\s+url\([^)]+\);?/gi, '')
      .replace(/<\/?\s*style[^>]*>/gi, '')
      .trim();

    // Selector tokens that can reach authentication elements (existing classes
    // on the generated page, auth ids, ancestor/blanket element selectors).
    const authSelectorToken =
      /(^|[\s,>+~(.])(?:\*|html|body|div|form|input|button|label|\.fi|\.fg|\.fl|\.card|\.btn|#username|#password|#submitBtn)(?=[\s,:.\[#{+>~)]|$)/i;
    const hidingDeclaration =
      /(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?![.\d])|height\s*:\s*0(?![.\d])|max-height\s*:\s*0|width\s*:\s*0(?![.\d]))\s*(?:!important)?\s*;?/gi;

    return cleaned.replace(/([^{}]+)\{([^{}]*)\}/g, (_rule, selector: string, body: string) => {
      if (authSelectorToken.test(selector)) {
        body = body.replace(hidingDeclaration, '');
      }
      return `${selector}{${body}}`;
    });
  }

  /**
   * Defensive CSS guard appended AFTER user customCss so that custom styling
   * cannot hide the core authentication fields (username/password groups,
   * labels, inputs, form and submit button) via display:none / visibility /
   * opacity tricks that survive sanitization (e.g. escaped selectors).
   * Equal-specificity rules from customCss lose to this guard because it is
   * emitted later in the stylesheet; both use !important. Inputs with
   * type="hidden" (voucher-mode password carrier) carry no class and are
   * intentionally NOT targeted so they stay hidden.
   */
  private readonly authFieldCssGuard =
    '.card,.fg,.fl,.fi,#username,#submitBtn,form[name=login]{display:block!important;visibility:visible!important;opacity:1!important}';

  /**
   * Compiles the production MikroTik login.html or safe browser preview.
   */
  compileLoginHtml(config: HotspotPortalConfig, mode: 'preview' | 'router' = 'router'): string {
    const isPreview = mode === 'preview';
    const networkName = this.sanitizeText(config.networkName || 'شبكة الإنترنت');
    const title = this.sanitizeText(config.title || 'مرحباً بكم في شبكتنا');
    const subtitle = this.sanitizeText(config.subtitle || 'أدخل كود الكرت للاتصال الفوري');
    const contactPhone = this.sanitizeText(config.contactPhone);
    const termsText = this.sanitizeText(config.termsText);
    const footerText = this.sanitizeText(config.footerText || 'مدعوم بواسطة منصة SudaFi');
    const customCss = this.sanitizeCss(config.customCss);

    const primaryColor = config.primaryColor || '#0EA5E9';
    const accentColor = config.accentColor || '#10B981';
    const backgroundColor = config.backgroundColor || '#0F172A';
    const cardColor = config.cardColor || '#1E293B';
    const textColor = config.textColor || '#F8FAFC';

    const isVoucherOnly = config.loginMethod === HotspotPortalLoginMethod.VOUCHER;
    const isUserPass = config.loginMethod === HotspotPortalLoginMethod.USER_PASS;
    const isBoth = config.loginMethod === HotspotPortalLoginMethod.BOTH;

    const formAction = isPreview ? '#' : '$(link-login-only)';
    const dstValue = isPreview ? 'https://google.com' : '$(link-orig)';
    const errorBlock = isPreview
      ? ''
      : `$(if error)<div class="err"><span>$(error)</span></div>$(endif)`;
    const chapForm = isPreview
      ? ''
      : `$(if chap-id)<form name="sendin" action="$(link-login-only)" method="post" style="display:none"><input type="hidden" name="username"/><input type="hidden" name="password"/><input type="hidden" name="dst" value="$(link-orig)"/><input type="hidden" name="popup" value="true"/></form>$(endif)`;
    const chapIdExpr = isPreview ? '""' : '"$(chap-id)"';
    const chapChalExpr = isPreview ? '""' : '"$(chap-challenge)"';

    const fieldsHtml = isVoucherOnly
      ? `<div class="fg"><label class="fl" for="username">كود كرت الإنترنت</label><input class="fi" id="username" name="username" type="text" placeholder="مثال: 78945612" required autofocus autocomplete="off" autocorrect="off" autocapitalize="none"><input type="hidden" id="password" name="password" value=""></div>`
      : isUserPass
        ? `<div class="fg"><label class="fl" for="username">اسم المستخدم</label><input class="fi" id="username" name="username" type="text" placeholder="اسم المستخدم" required autofocus autocomplete="off" autocapitalize="none"></div><div class="fg"><label class="fl" for="password">كلمة المرور</label><input class="fi" id="password" name="password" type="password" placeholder="••••••••" required></div>`
        : `<div class="fg"><label class="fl" for="username">اسم المستخدم أو كود الكرت</label><input class="fi" id="username" name="username" type="text" placeholder="أدخل الحساب أو الكرت" required autofocus autocomplete="off" autocapitalize="none"></div><div class="fg"><label class="fl" for="password">كلمة المرور (اتركها فارغة للكروت)</label><input class="fi" id="password" name="password" type="password" placeholder="كلمة المرور"></div>`;

    // Compact self-contained HTML (< 3.8KB) to fit RouterOS /file/set 4KB limit safely while supporting both CHAP & PAP
    return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><title>${networkName}</title><style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:system-ui,sans-serif;background:${backgroundColor};color:${textColor};min-height:100vh;display:flex;flex-direction:column;justify-content:center;align-items:center;padding:16px}.card{background:${cardColor};border-radius:16px;width:100%;max-width:400px;padding:24px 20px;border:1px solid rgba(128,128,128,.25);border-top:4px solid ${primaryColor}}.hd{text-align:center;margin-bottom:16px}.logo{max-width:72px;max-height:72px;margin-bottom:8px;border-radius:12px}.badge{display:inline-block;padding:4px 12px;background:rgba(128,128,128,.12);border-radius:50px;font-size:13px;font-weight:600;color:${primaryColor};margin-bottom:6px}.ttl{font-size:20px;font-weight:700;color:${textColor};margin-bottom:4px}.sub,.sup,.ft{font-size:12px;color:${textColor};opacity:.75;text-align:center}.err{background:rgba(239,68,68,.15);border:1px solid #ef4444;color:#ef4444;padding:10px;border-radius:10px;margin-bottom:12px;font-size:13px;text-align:center}.fg{margin-bottom:12px}.fl{display:block;font-size:13px;font-weight:600;margin-bottom:5px;color:${textColor}}.fi{display:block;width:100%;padding:12px;background:rgba(128,128,128,.14);border:1.5px solid rgba(128,128,128,.35);border-radius:10px;color:${textColor};font-size:16px;text-align:center}.fi:focus{outline:none;border-color:${primaryColor}}.btn{width:100%;padding:13px;background:${primaryColor};border:none;border-radius:10px;color:#fff;font-size:16px;font-weight:700;cursor:pointer;margin-top:6px}.sup{margin-top:14px;padding-top:10px;border-top:1px solid rgba(128,128,128,.2)}.ph{color:${accentColor};font-weight:600;direction:ltr;display:inline-block}.ft{margin-top:14px;font-size:11px;opacity:.6}${customCss}${this.authFieldCssGuard}</style></head><body>${chapForm}<div class="card"><div class="hd">${config.logoUrl ? `<img class="logo" src="${this.sanitizeText(config.logoUrl)}" alt="Logo">` : ''}<div><span class="badge">${networkName}</span></div><h1 class="ttl">${title}</h1><p class="sub">${subtitle}</p></div>${errorBlock}<form name="login" action="${formAction}" method="post" onsubmit="return doLogin()"><input type="hidden" name="dst" value="${dstValue}"><input type="hidden" name="popup" value="true">${fieldsHtml}<button type="submit" class="btn" id="submitBtn">تسجيل الدخول والاتصال</button></form>${(contactPhone || termsText) ? `<div class="sup">${contactPhone ? `<div>خدمة العملاء: <span class="ph">${contactPhone}</span></div>` : ''}${termsText ? `<div>${termsText}</div>` : ''}</div>` : ''}</div><div class="ft">${footerText}</div><script src="md5.js"></script><script>function doLogin(){var u=document.getElementById('username'),p=document.getElementById('password'),b=document.getElementById('submitBtn');if(!u)return true;var uv=u.value.trim(),pv=p?p.value:'';if(${isVoucherOnly}){pv=uv;if(p)p.value=uv}else if(${isBoth}&&(!pv||pv.trim()==='')){pv=uv;if(p)p.value=uv}if(b){b.disabled=true;b.innerText='جاري الاتصال...'}var cid=${chapIdExpr},cch=${chapChalExpr};if(cid&&cch&&document.sendin&&typeof hexMD5==='function'){document.sendin.username.value=uv;document.sendin.password.value=hexMD5(cid+pv+cch);document.sendin.submit();return false}return true}</script></body></html>`;
  }

  /**
   * Compiles the companion status.html (active session overview and logoff).
   */
  compileStatusHtml(config: HotspotPortalConfig, mode: 'preview' | 'router' = 'router'): string {
    const isPreview = mode === 'preview';
    const networkName = this.sanitizeText(config.networkName || 'شبكة الإنترنت');
    const primaryColor = config.primaryColor || '#0EA5E9';
    const accentColor = config.accentColor || '#10B981';
    const backgroundColor = config.backgroundColor || '#0F172A';
    const cardColor = config.cardColor || '#1E293B';
    const textColor = config.textColor || '#F8FAFC';

    const logoffAction = isPreview ? '#' : '$(link-logout)';
    const usernameVar = isPreview ? 'TEST-VOUCHER-01' : '$(username)';
    const ipVar = isPreview ? '192.168.88.105' : '$(ip)';
    const uptimeVar = isPreview ? '01:24:30' : '$(uptime)';
    const bytesInVar = isPreview ? '145.2 MB' : '$(bytes-in-nice)';
    const bytesOutVar = isPreview ? '32.1 MB' : '$(bytes-out-nice)';
    const remainVar = isPreview ? '3 ساعات' : '$(session-time-left)';

    return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>حالة الاتصال — ${networkName}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: ${backgroundColor};
      color: ${textColor};
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: center;
      padding: 16px;
    }
    .status-card {
      background: ${cardColor};
      border-radius: 20px;
      width: 100%;
      max-width: 400px;
      padding: 28px;
      box-shadow: 0 20px 40px rgba(0,0,0,0.4);
      border: 1px solid rgba(255,255,255,0.08);
      border-top: 4px solid ${primaryColor};
      text-align: center;
    }
    .status-badge {
      display: inline-block;
      padding: 6px 16px;
      background: rgba(16, 185, 129, 0.15);
      color: ${accentColor};
      border-radius: 50px;
      font-size: 14px;
      font-weight: 700;
      margin-bottom: 16px;
    }
    .user-greeting {
      font-size: 18px;
      font-weight: 700;
      margin-bottom: 20px;
    }
    .metric-row {
      display: flex;
      justify-content: space-between;
      padding: 10px 0;
      border-bottom: 1px solid rgba(255,255,255,0.06);
      font-size: 14px;
    }
    .metric-label { color: rgba(255,255,255,0.6); }
    .metric-val { font-weight: 600; color: ${textColor}; direction: ltr; }
    .logout-btn {
      margin-top: 22px;
      width: 100%;
      padding: 12px;
      background: rgba(239, 68, 68, 0.2);
      border: 1px solid rgba(239, 68, 68, 0.4);
      color: #F87171;
      border-radius: 12px;
      font-size: 15px;
      font-weight: 700;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <div class="status-card">
    <div class="status-badge">● متصل بالإنترنت بنجاح</div>
    <div class="user-greeting">${networkName}</div>

    <div class="metric-row">
      <span class="metric-label">المشترك / الكرت:</span>
      <span class="metric-val">${usernameVar}</span>
    </div>
    <div class="metric-row">
      <span class="metric-label">عنوان IP:</span>
      <span class="metric-val">${ipVar}</span>
    </div>
    <div class="metric-row">
      <span class="metric-label">مدة الاتصال:</span>
      <span class="metric-val">${uptimeVar}</span>
    </div>
    <div class="metric-row">
      <span class="metric-label">التنزيل:</span>
      <span class="metric-val">${bytesOutVar}</span>
    </div>
    <div class="metric-row">
      <span class="metric-label">الرفع:</span>
      <span class="metric-val">${bytesInVar}</span>
    </div>
    ${config.showRemainingTime ? `
    <div class="metric-row">
      <span class="metric-label">الوقت المتبقي:</span>
      <span class="metric-val">${remainVar}</span>
    </div>
    ` : ''}

    <form action="${logoffAction}" method="post">
      <button type="submit" class="logout-btn">قطع الاتصال (تسجيل الخروج)</button>
    </form>
  </div>
</body>
</html>`;
  }

  /**
   * Bundles all necessary files ready for deployment to MikroTik RouterOS storage.
   */
  compileMd5Js(): string {
    return `function hexMD5(s){function r(n,c){return(n<<c)|(n>>>(32-c))}function a(q,a,b,x,s,t){a=m(m(a,q),m(x,t));return m(r(a,s),b)}function f(a1,b,c,d,x,s,t){return a((b&c)|((~b)&d),a1,b,x,s,t)}function g(a1,b,c,d,x,s,t){return a((b&d)|(c&(~d)),a1,b,x,s,t)}function h(a1,b,c,d,x,s,t){return a(b^c^d,a1,b,x,s,t)}function i(a1,b,c,d,x,s,t){return a(c^(b|(~d)),a1,b,x,s,t)}function m(x,y){var l=(x&65535)+(y&65535),u=(x>>16)+(y>>16)+(l>>16);return(u<<16)|(l&65535)}var x=[],l=s.length,k;for(k=0;k<l*8;k+=8)x[k>>5]|=(s.charCodeAt(k/8)&255)<<(k%32);x[l*8>>5]|=128<<((l*8)%32);x[(((l*8+64)>>>9)<<4)+14]=l*8;var A=1732584193,B=-271733879,C=-1732584194,D=271733878;for(k=0;k<x.length;k+=16){var oA=A,oB=B,oC=C,oD=D;A=f(A,B,C,D,x[k+0],7,-680876936);D=f(D,A,B,C,x[k+1],12,-389564586);C=f(C,D,A,B,x[k+2],17,606105819);B=f(B,C,D,A,x[k+3],22,-1044525330);A=f(A,B,C,D,x[k+4],7,-176418897);D=f(D,A,B,C,x[k+5],12,1200080426);C=f(C,D,A,B,x[k+6],17,-1473231341);B=f(B,C,D,A,x[k+7],22,-45705983);A=f(A,B,C,D,x[k+8],7,1770035416);D=f(D,A,B,C,x[k+9],12,-1958414417);C=f(C,D,A,B,x[k+10],17,-42063);B=f(B,C,D,A,x[k+11],22,-1990404162);A=f(A,B,C,D,x[k+12],7,1804603682);D=f(D,A,B,C,x[k+13],12,-40341101);C=f(C,D,A,B,x[k+14],17,-1502002290);B=f(B,C,D,A,x[k+15],22,1236535329);A=g(A,B,C,D,x[k+1],5,-165796510);D=g(D,A,B,C,x[k+6],9,-1069501632);C=g(C,D,A,B,x[k+11],14,643717713);B=g(B,C,D,A,x[k+0],20,-373897302);A=g(A,B,C,D,x[k+5],5,-701558691);D=g(D,A,B,C,x[k+10],9,38016083);C=g(C,D,A,B,x[k+15],14,-660478335);B=g(B,C,D,A,x[k+4],20,-405537848);A=g(A,B,C,D,x[k+9],5,568446438);D=g(D,A,B,C,x[k+14],9,-1019803690);C=g(C,D,A,B,x[k+3],14,-187363961);B=g(B,C,D,A,x[k+8],20,1163531501);A=g(A,B,C,D,x[k+13],5,-1444681467);D=g(D,A,B,C,x[k+2],9,-51403784);C=g(C,D,A,B,x[k+7],14,1735328473);B=g(B,C,D,A,x[k+12],20,-1926607734);A=h(A,B,C,D,x[k+5],4,-378558);D=h(D,A,B,C,x[k+8],11,-2022574463);C=h(C,D,A,B,x[k+11],16,1839030562);B=h(B,C,D,A,x[k+14],23,-35309556);A=h(A,B,C,D,x[k+1],4,-1530992060);D=h(D,A,B,C,x[k+4],11,1272893353);C=h(C,D,A,B,x[k+7],16,-155497632);B=h(B,C,D,A,x[k+10],23,-1094730640);A=h(A,B,C,D,x[k+13],4,681279174);D=h(D,A,B,C,x[k+0],11,-358537222);C=h(C,D,A,B,x[k+3],16,-722521979);B=h(B,C,D,A,x[k+6],23,76029189);A=h(A,B,C,D,x[k+9],4,-640364487);D=h(D,A,B,C,x[k+12],11,-421815835);C=h(C,D,A,B,x[k+15],16,530742520);B=h(B,C,D,A,x[k+2],23,-995338651);A=i(A,B,C,D,x[k+0],6,-198630844);D=i(D,A,B,C,x[k+7],10,1126891415);C=i(C,D,A,B,x[k+14],15,-1416354905);B=i(B,C,D,A,x[k+5],21,-57434055);A=i(A,B,C,D,x[k+12],6,1700485571);D=i(D,A,B,C,x[k+3],10,-1894986606);C=i(C,D,A,B,x[k+10],15,-1051523);B=i(B,C,D,A,x[k+1],21,-2054922799);A=i(A,B,C,D,x[k+8],6,1873313359);D=i(D,A,B,C,x[k+15],10,-30611744);C=i(C,D,A,B,x[k+6],15,-1560198380);B=i(B,C,D,A,x[k+13],21,1309151649);A=i(A,B,C,D,x[k+4],6,-145523070);D=i(D,A,B,C,x[k+11],10,-1120210379);C=i(C,D,A,B,x[k+2],15,718787259);B=i(B,C,D,A,x[k+9],21,-343485551);A=m(A,oA);B=m(B,oB);C=m(C,oC);D=m(D,oD)}var H='0123456789abcdef',o='',w=[A,B,C,D];for(k=0;k<4;k++)for(var j=0;j<4;j++)o+=H.charAt((w[k]>>(j*8+4))&15)+H.charAt((w[k]>>(j*8))&15);return o}`;
  }

  compileAllFiles(config: HotspotPortalConfig): CompiledPortalFiles {
    const loginHtml = this.compileLoginHtml(config, 'router');
    const statusHtml = this.compileStatusHtml(config, 'router');
    const md5Js = this.compileMd5Js();

    return {
      loginHtml,
      statusHtml,
      files: [
        { name: 'login.html', content: loginHtml },
        { name: 'status.html', content: statusHtml },
        { name: 'md5.js', content: md5Js },
      ],
    };
  }
}
