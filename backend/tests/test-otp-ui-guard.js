#!/usr/bin/env node
/* P1-6 防呆：SMS 未開時 OTP 入口 */
const fs=require("fs"),path=require("path");
const login=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/login.html"),"utf8");
const otp=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/login-otp.html"),"utf8");
let pass = 0;
let fail = 0;
const ok = (n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("login 冇 OTP 連結",!/href="login-otp\.html"/.test(login));
ok("login 顯示暫未開放",login.includes("電話驗證碼登入／註冊暫未開放"));
ok("login 引導電郵註冊",login.includes('href="register.html"'));
ok("OTP 頁有暫停卡",otp.includes('id="otpClosed"'));
ok("OTP 頁標題暫未開放",otp.includes("電話驗證碼登入暫未開放"));
ok("OTP 表單隱藏 step1",/id="step1"[^>]*style="display:none"/.test(otp));
ok("OTP 表單隱藏 step2",/id="step2"[^>]*style="display:none"/.test(otp));
ok("OTP 頁有電郵登入",otp.includes('href="login.html"'));
ok("OTP 頁有電郵註冊",otp.includes('href="register.html"'));
ok("OTP 頁有 WhatsApp",otp.includes("wa.me/85290335538"));
console.log(`\n${fail===0?"✅":"❌"} P1-6 防呆：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);
