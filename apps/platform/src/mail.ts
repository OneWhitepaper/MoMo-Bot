import nodemailer from "nodemailer";

export interface PlatformMail {
  to: string;
  subject: string;
  text: string;
}

export type SendMail = (message: PlatformMail) => Promise<void>;

export function smtpMailer(url: string, from: string): SendMail {
  const transport = nodemailer.createTransport(url, { from });
  return async message => {
    await transport.sendMail(message);
  };
}
