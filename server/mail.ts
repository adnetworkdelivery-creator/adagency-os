import nodemailer from 'nodemailer';

export type SendMail = (to: string, subject: string, text: string) => Promise<unknown>;

/** Outgoing email over SMTP; null when it is not set up. The defaults fit a Gmail account with an app password. */
export function mailFromEnv(): SendMail | null {
  const { SMTP_HOST: host = 'smtp.gmail.com', SMTP_PORT = '465', SMTP_USER: user, SMTP_PASS, MAIL_FROM } = process.env;
  if (!user || !SMTP_PASS) return null;
  const port = Number(SMTP_PORT), secure = port === 465;
  // Google shows app passwords in groups of four; the spaces are not part of the password.
  const pass = host === 'smtp.gmail.com' ? SMTP_PASS.replace(/\s/g, '') : SMTP_PASS;
  const smtp = nodemailer.createTransport({ host, port, secure, requireTLS: !secure, auth: { user, pass }, connectionTimeout: 15_000, socketTimeout: 30_000 });
  return (to, subject, text) => smtp.sendMail({ from: { name: 'AD Network Social Studio', address: MAIL_FROM || user }, to: { name: '', address: to }, subject, text });
}
