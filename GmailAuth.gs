/**
 * Flow Google authentication only.
 * IMPORTANT: Do not put setupFlow/db_/flowRpc/route_ in this file.
 * Apps Script .gs files share one global namespace.
 */

function googleLogin_(r){const p=PropertiesService.getScriptProperties(),b=r.body||{},email=String(b.email||'').trim().toLowerCase(),u=users_().find(x=>x.id===email&&!x.disabled),now=Date.now(),key='OTP_'+email;
 if(r.path==='/email-code'){if(!u)throw authError('Email chưa được cấp quyền.',403);const old=JSON.parse(p.getProperty(key)||'null');if(old&&now-old.sent<60000)throw authError('Chờ 60 giây trước khi yêu cầu mã mới.',429);const day=new Date().toISOString().slice(0,10),dailyKey='EMAIL_RATE_'+day,count=Number(p.getProperty(dailyKey)||0);if(count>=50)throw authError('Đã đạt giới hạn 50 mã/ngày của ứng dụng.',429);const secret=Utilities.getUuid(),code=String(parseInt(secret.replace(/-/g,'').slice(0,8),16)%1000000).padStart(6,'0');p.setProperty(key,JSON.stringify({hash:otpHash_(email+':'+code),sent:now,expires:now+600000,attempts:0}));p.setProperty(dailyKey,String(count+1));MailApp.sendEmail(email,'Mã đăng nhập Flow','Mã đăng nhập Flow của bạn: '+code+'\nCó hiệu lực 10 phút. Không chia sẻ mã này.');return {ok:true};}
 if(r.path==='/verify-code'){const record=JSON.parse(p.getProperty(key)||'null');if(!u||!record||record.expires<now||record.attempts>=5)throw authError('Mã hết hạn hoặc không hợp lệ.',401);record.attempts++;p.setProperty(key,JSON.stringify(record));if(record.hash!==otpHash_(email+':'+String(b.code||'')))throw authError('Mã không đúng.',401);p.deleteProperty(key);const token=Utilities.getUuid()+Utilities.getUuid();p.setProperty('SESSION_'+otpHash_(token),JSON.stringify({email,expires:now+43200000}));return {user:u,token};}throw authError('Lệnh đăng nhập không hợp lệ.');}

function otpHash_(value){return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,value,Utilities.Charset.UTF_8));}

function sessionUser_(token){if(!token)return null;const p=PropertiesService.getScriptProperties(),key='SESSION_'+otpHash_(token),record=JSON.parse(p.getProperty(key)||'null');if(!record)return null;if(record.expires<Date.now()){p.deleteProperty(key);return null;}return users_().find(u=>u.id===record.email&&!u.disabled)||null;}