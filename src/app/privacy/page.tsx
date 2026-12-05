import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { t } from "@/lib/i18n/ja";

export const metadata: Metadata = { title: "プライバシーポリシー" };

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="font-medium">{title}</h2>
      <div className="text-muted-foreground space-y-2 text-sm">{children}</div>
    </section>
  );
}

function List({ children }: { children: ReactNode }) {
  return <ul className="list-disc space-y-1 pl-5">{children}</ul>;
}

export default function PrivacyPage() {
  return (
    <main className="mx-auto w-full max-w-2xl space-y-6 px-5 py-12 leading-relaxed">
      <Link href="/" className="text-muted-foreground text-sm hover:underline">
        ← {t.app.name}
      </Link>
      <h1 className="text-2xl font-semibold tracking-tight">プライバシーポリシー</h1>
      <p className="text-muted-foreground text-sm">
        {t.app.name}（以下「本サービス」）の運営者は、利用者の個人情報を、個人情報の保護に関する法律その他の法令に従って取り扱います。
        このページでは、何を受け取り、何に使い、どこに保存し、運営者を含めて誰に何が見えるのかを説明します。
      </p>

      <Section title="運営者">
        <List>
          <li>名称：Memoca 運営者</li>
          <li>氏名と住所：ご請求があれば、遅滞なくお知らせします。</li>
          <li>
            連絡先：
            <Link href="/contact" className="underline">
              お問い合わせ
            </Link>
          </li>
        </List>
      </Section>

      <Section title="受け取る情報">
        <List>
          <li>
            Google でログインしたときに Google から受け取る、メールアドレス・表示名・プロフィール画像と、
            ログインを続けるための Google の認証情報（トークン）。Google のパスワードは受け取りません。
            Google ドライブなど、ほかの情報にはアクセスしません。
          </li>
          <li>利用者が作ったメモ、フォルダ、画像・動画などのファイル、Todo のリマインダー、設定。</li>
          <li>
            ログイン中の端末の記録（IP アドレスとブラウザの種類）、同期のために端末ごとに作る識別子、
            通知を受け取る端末の宛先（Web Push の購読情報）。
          </li>
          <li>
            お問い合わせを送ったときの内容と返信先のメールアドレス（ログインしているときはアカウントのメールアドレス）、
            使っている端末とブラウザの種類、{t.app.name} の版。メモの中身は送られません。
            ログインせずに送ったときは、送りすぎを防ぐため、IP アドレスから作った値（IP アドレスには戻せません）を
            1 時間だけ使います。
          </li>
          <li>
            本サービスを配信する事業者が通常記録する、アクセス時の IP アドレス、ブラウザの種類、日時など。
          </li>
        </List>
        <p>
          金庫のパスワードとリカバリーキーは受け取りません。広告やアクセス解析のための情報は集めず、
          そのためのクッキーも使いません（ログインを続けるためのクッキーだけを使います）。
        </p>
      </Section>

      <Section title="使う目的">
        <List>
          <li>メモの保存と、端末どうしの同期、リマインダーの通知など、本サービスを提供するため。</li>
          <li>ログインした人が本人であることを確かめるため。</li>
          <li>お問い合わせへのお返事と、不具合の調査・改善のため。</li>
          <li>保存容量や送信量の上限を守り、不正な利用や過度な負荷を防ぐため。</li>
          <li>本サービスについての大切なお知らせを伝えるため。</li>
        </List>
        <p>これ以外の目的には使いません。広告には使いません。</p>
      </Section>

      <Section title="運営者に見えるもの・見えないもの">
        <p>
          <span className="text-foreground font-medium">ロックしたメモ：</span>
          本文、タイトル、添付ファイル（ファイル名と形式を含む）、以前の版は、端末の中で AES-256-GCM
          により暗号化してから送られます。開くための鍵はサーバーに送られないため、運営者を含め、誰も中身を読めません。
        </p>
        <p>ただし、仕組みの上で次のことは暗号化されず、サーバーから見えます。</p>
        <List>
          <li>フォルダの名前（ロックしたフォルダの名前を含む）と、フォルダの階層</li>
          <li>メモの件数・データの大きさ・作成と更新の日時、どのフォルダにあるか、並び順とピン留め</li>
          <li>
            添付ファイルの大まかな種類（画像・動画・その他）、画像と動画の縦横の大きさ、どのメモがどのファイルを使っているか（使われなくなったファイルを削除するため）
          </li>
          <li>金庫に登録したパスキーにつけた名前（「iPhone」など）</li>
        </List>
        <p>
          <span className="text-foreground font-medium">ロックしていないメモ：</span>
          通信の途中と保存先では暗号化されていますが、サービスの仕組みの上、運営者が技術的に読める状態にあります。
          運営者は、利用者から調査を頼まれた場合と、法令に基づく場合を除き、中身を見ません。
          見られたくない内容は、ロックしてお使いください。
        </p>
        <p>
          <span className="text-foreground font-medium">Todo のリマインダー：</span>
          決めた時刻に通知を送るため、項目の名前と時刻を暗号化せずにサーバーに保存し、送ったあとに消します。
          通知の中身は、端末に届くまで暗号化されていて、通知を中継する事業者（Apple や Google など）からは読めません。
        </p>
        <p>
          <span className="text-foreground font-medium">管理画面：</span>
          運営者の管理画面に出るのは、メールアドレス、表示名、使っている容量、登録日と、届いたお問い合わせです。
        </p>
      </Section>

      <Section title="保存先と、扱いを任せる事業者">
        <p>本サービスは次の事業者のサービスを使っており、その範囲で情報の扱いを任せています。</p>
        <List>
          <li>Convex（データベースとファイルの保存）</li>
          <li>Vercel（アプリの配信）</li>
          <li>Google（ログイン）</li>
          <li>各ブラウザの通知サービス（Apple、Google、Mozilla など。リマインダーの配信）</li>
          <li>GitHub（デスクトップ版の配布と、更新の確認。デスクトップ版は更新の有無を GitHub に問い合わせます）</li>
        </List>
        <p>
          これらの事業者は主に米国にあり、データは米国のサーバーに保存されます。
          米国の個人情報の保護に関する制度については、個人情報保護委員会のウェブサイトで紹介されています。
          運営者は、各事業者が安全管理の措置を講じていることを確かめたうえで使っています。
        </p>
        <p>
          端末の中にも、オフラインで使うためにデータの複製を保存します（ブラウザの IndexedDB）。ログアウトすると消えます。
          デスクトップ版は、Touch ID や Windows Hello で金庫を開くための秘密を、その端末の中にだけ保存します。
        </p>
      </Section>

      <Section title="第三者への提供">
        <p>
          利用者の同意がある場合と、法令に基づく場合など法律が認める場合を除き、個人情報を第三者に提供しません。
        </p>
      </Section>

      <Section title="保存する期間">
        <List>
          <li>アカウントがある間、作ったデータを保存します。</li>
          <li>ゴミ箱に入れたものは、設定した日数（初めは 30 日）がたつと完全に削除します。</li>
          <li>メモの以前の版は、最長 30 日保存します。</li>
          <li>
            どのメモからも使われなくなったファイルは 30 日後に、より小さく作り直したファイルの元は 7 日後に削除します。
          </li>
          <li>
            完全に削除したメモとフォルダは、中身を消したうえで、ほかの端末に削除を伝えるための記録（識別子と日時）だけを 90 日残します。
          </li>
          <li>
            お問い合わせは、お返事と記録のために保存し、アカウントを削除しても残ります。消したいときはお問い合わせからお知らせください。
          </li>
          <li>
            障害に備えたデータベースのバックアップを、暗号化した保存先に最長 30 日保管し、過ぎたものは削除します。
            アカウントを削除しても、その日数がたつまではバックアップの中に残ります。
          </li>
        </List>
      </Section>

      <Section title="アカウントの削除">
        <p>
          設定画面からいつでもアカウントを削除できます。削除すると、メモ、フォルダ、ファイル、以前の版、リマインダー、
          金庫、ログインの記録と Google から受け取った情報をサーバーから削除します。削除したデータは元に戻せません。
        </p>
      </Section>

      <Section title="パスワードを忘れた場合">
        <p>
          金庫のパスワード、リカバリーキー、登録したパスキー（Face ID など）と、デスクトップ版の Touch ID・Windows Hello
          をすべて失うと、ロックしたメモは復元できません。運営者にも復旧できません。
        </p>
      </Section>

      <Section title="安全のための取り組み">
        <List>
          <li>通信はすべて暗号化しています（HTTPS）。</li>
          <li>サーバーは、ログインした本人のデータにしか読み書きを許しません。管理画面を使えるのは運営者だけです。</li>
          <li>ロックしたメモは端末の中で暗号化し、鍵をサーバーに送りません。</li>
          <li>アカウントごとに、保存容量と、短い時間に送れる量に上限を設けています。</li>
          <li>使っている部品の既知の脆弱性を見張り、見つかれば更新します。</li>
          <li>デスクトップ版の更新は署名を確かめてから入れます。</li>
        </List>
      </Section>

      <Section title="開示・訂正・利用停止・削除のご請求">
        <p>
          ご自身の個人情報の開示、訂正、利用の停止、削除などを求めるときは、
          <Link href="/contact" className="underline">
            お問い合わせ
          </Link>
          からご連絡ください。ご本人であることを確かめたうえで、法令に従い遅滞なく対応します。
        </p>
      </Section>

      <Section title="このポリシーの変更">
        <p>
          内容を変えるときは、このページと、アプリの「お知らせ」でお知らせします。大切な変更は、変更の前にお知らせします。
        </p>
        <p>制定：2026年9月17日　改定：2026年12月6日</p>
      </Section>
    </main>
  );
}
