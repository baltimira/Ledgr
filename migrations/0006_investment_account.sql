-- Ties one account to the investment portfolio as its cash. Supersedes the
-- "deliberately unconnected" note in 0005: a buy now takes its amount out of
-- the linked account and a sell puts it back (traspasos move no cash), and
-- net worth counts the portfolio's market value on top of account balances.
--
-- A flag on the account rather than a meta key so the balance view can read
-- it per row. The partial unique index is what holds it to one account; drop
-- the index to allow more.
ALTER TABLE accounts
  ADD COLUMN isInvestmentAccount INTEGER NOT NULL DEFAULT 0 CHECK (isInvestmentAccount IN (0, 1));

CREATE UNIQUE INDEX ux_accounts_investmentAccount ON accounts (isInvestmentAccount)
  WHERE isInvestmentAccount = 1;

DROP VIEW accountBalances;

CREATE VIEW accountBalances AS
SELECT
  a.id,
  a.name,
  a.icon,
  a.sortOrder,
  a.deletedAt,
  a.initialBalanceCents,
  a.isInvestmentAccount,
  a.initialBalanceCents
    + coalesce((SELECT sum(t.amountCents) FROM transactions t
                WHERE t.accountId = a.id AND t.kind = 'income'), 0)
    - coalesce((SELECT sum(t.amountCents) FROM transactions t
                WHERE t.accountId = a.id AND t.kind = 'expense'), 0)
    + coalesce((SELECT sum(r.amountCents) FROM transfers r
                WHERE r.toAccountId = a.id), 0)
    - coalesce((SELECT sum(r.amountCents) FROM transfers r
                WHERE r.fromAccountId = a.id), 0)
    + CASE WHEN a.isInvestmentAccount = 1 THEN
        coalesce((SELECT sum(CASE o.kind WHEN 'sell' THEN o.amountCents
                                         WHEN 'buy' THEN -o.amountCents
                                         ELSE 0 END)
                  FROM investmentOrders o), 0)
      ELSE 0 END
    AS balanceCents
FROM accounts a;
