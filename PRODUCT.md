# Chinitsu Mahjong

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

SolidJS、TypeScript、Vite。Cloudflare Workers と卓ごとの Durable Object、D1。Rust/Wasm の判定器はサーバー専用。

## Users

PC やスマートフォンで友人と二人麻雀を打つ人。

## Product Purpose

索子36枚だけで、聴牌や和了を自分で見抜く。誤宣言も対局の結果になる。

## Product Principles

- 公開情報が同じなら、手牌によらず同じ操作・確認・応答の機会を提供する。
- 誤タップは確定前に取り消せる。確定後の誤宣言と通信の失敗を区別する。
- 対局中に相手の手牌や山順を送らない。招待は空席への参加用であり、本人確認には使わない。
- 詳細は[仕様書](docs/specification.md)を優先する。画面は藍色の対面卓を基準に、縦スマホは手牌一列・中央の山・下側操作、横スマホとPCは右側操作とし、オンライン専用PWA・縦横対応で段階5に仕上げる。
