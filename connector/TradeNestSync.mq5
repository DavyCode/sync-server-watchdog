//+------------------------------------------------------------------+
//| TradeNest FX Sync for MetaTrader 5                                  |
//| Reads closed and open deals and sends them to your journal.       |
//| It never places, changes or closes a trade.                       |
//|                                                                   |
//| Setup:                                                            |
//| 1. In MetaTrader: Tools > Options > Expert Advisors, tick "Allow  |
//|    WebRequest for listed URL" and add your journal's address.     |
//| 2. Open this file in MetaEditor and press Compile.                |
//| 3. Drag it onto any chart, and paste in the address and token.    |
//| MetaTrader must stay running for new trades to arrive.            |
//+------------------------------------------------------------------+
#property copyright "TradeNest FX"
#property version   "1.00"
#property description "Sends your account's deals to your TradeNest FX journal. It can't trade."

input string JournalAddress = "";   // Journal address, from your journal's Accounts page
input string AccessToken    = "";   // Access token, shown when you added the account
input int    SyncSeconds    = 60;   // How often to check, in seconds

#define BATCH_SIZE 200
#define OVERLAP_SECONDS 172800
#define TICK_SECONDS 5

datetime g_lastSync = 0;
bool     g_newDeal  = true;

string JsonEscape(const string value)
  {
   string out = value;
   StringReplace(out, "\\", "\\\\");
   StringReplace(out, "\"", "\\\"");
   StringReplace(out, "\n", " ");
   StringReplace(out, "\r", " ");
   StringReplace(out, "\t", " ");
   // Other control characters would make the message unreadable.
   for(int i = StringLen(out) - 1; i >= 0; i--)
      if(StringGetCharacter(out, i) < 32)
         StringSetCharacter(out, i, ' ');
   return out;
  }

bool Send(const string deals)
  {
   string account = StringFormat("{\"login\":\"%I64d\",\"server\":\"%s\",\"currency\":\"%s\"}",
                                 AccountInfoInteger(ACCOUNT_LOGIN),
                                 JsonEscape(AccountInfoString(ACCOUNT_SERVER)),
                                 JsonEscape(AccountInfoString(ACCOUNT_CURRENCY)));
   long offset = (long)(TimeTradeServer() - TimeGMT());
   string body = "{\"platform\":\"mt5\",\"account\":" + account + ",\"gmtOffset\":" + IntegerToString(offset) + ",\"deals\":[" + deals + "]}";

   char request[], response[];
   int length = StringToCharArray(body, request, 0, WHOLE_ARRAY, CP_UTF8);
   ArrayResize(request, length - 1);
   string headers = "Content-Type: application/json\r\nAuthorization: Bearer " + AccessToken + "\r\n";
   string responseHeaders;
   ResetLastError();
   int status = WebRequest("POST", JournalAddress, headers, 15000, request, response, responseHeaders);
   if(status == -1)
     {
      int code = GetLastError();
      if(code == 4014)
         Comment("TradeNest FX Sync: add ", JournalAddress, " under Tools > Options > Expert Advisors.");
      else
         Comment("TradeNest FX Sync: couldn't reach your journal (error ", code, "). Trying again.");
      return false;
     }
   if(status < 200 || status >= 300)
     {
      Comment("TradeNest FX Sync: your journal refused the data: ", CharArrayToString(response, 0, WHOLE_ARRAY, CP_UTF8));
      return false;
     }
   return true;
  }

string DealJson(const ulong ticket)
  {
   string direction = HistoryDealGetInteger(ticket, DEAL_TYPE) == DEAL_TYPE_BUY ? "buy" : "sell";
   long entryCode = HistoryDealGetInteger(ticket, DEAL_ENTRY);
   string entry = entryCode == DEAL_ENTRY_IN ? "in" : (entryCode == DEAL_ENTRY_INOUT ? "inout" : "out");
   return StringFormat("{\"ticket\":\"%I64u\",\"positionId\":\"%I64d\",\"time\":%I64d,\"symbol\":\"%s\",\"type\":\"%s\",\"entry\":\"%s\",\"volume\":%s,\"price\":%s,\"sl\":%s,\"tp\":%s,\"commission\":%s,\"swap\":%s,\"fee\":%s,\"profit\":%s,\"comment\":\"%s\"}",
                       ticket,
                       HistoryDealGetInteger(ticket, DEAL_POSITION_ID),
                       HistoryDealGetInteger(ticket, DEAL_TIME),
                       JsonEscape(HistoryDealGetString(ticket, DEAL_SYMBOL)),
                       direction,
                       entry,
                       DoubleToString(HistoryDealGetDouble(ticket, DEAL_VOLUME), 8),
                       DoubleToString(HistoryDealGetDouble(ticket, DEAL_PRICE), 8),
                       DoubleToString(HistoryDealGetDouble(ticket, DEAL_SL), 8),
                       DoubleToString(HistoryDealGetDouble(ticket, DEAL_TP), 8),
                       DoubleToString(HistoryDealGetDouble(ticket, DEAL_COMMISSION), 2),
                       DoubleToString(HistoryDealGetDouble(ticket, DEAL_SWAP), 2),
                       DoubleToString(HistoryDealGetDouble(ticket, DEAL_FEE), 2),
                       DoubleToString(HistoryDealGetDouble(ticket, DEAL_PROFIT), 2),
                       JsonEscape(StringSubstr(HistoryDealGetString(ticket, DEAL_COMMENT), 0, 150)));
  }

// Each token keeps its own place, so a new connection in the journal gets the full history again.
string CursorKey()
  {
   return StringFormat("TradeNestSync.%I64d.%s", AccountInfoInteger(ACCOUNT_LOGIN), StringSubstr(AccessToken, MathMax(StringLen(AccessToken) - 6, 0)));
  }

void Sync()
  {
   // At terminal startup the account may not be signed in yet.
   if(AccountInfoInteger(ACCOUNT_LOGIN) == 0)
      return;
   string g_key = CursorKey();
   datetime cursor = GlobalVariableCheck(g_key) ? (datetime)GlobalVariableGet(g_key) : 0;
   datetime from = cursor > OVERLAP_SECONDS ? cursor - OVERLAP_SECONDS : 0;
   if(!HistorySelect(from, TimeTradeServer() + 86400))
      return;
   int total = HistoryDealsTotal();
   string batch = "";
   int inBatch = 0;
   datetime newest = cursor;
   for(int i = 0; i < total; i++)
     {
      ulong ticket = HistoryDealGetTicket(i);
      if(ticket == 0)
         continue;
      long type = HistoryDealGetInteger(ticket, DEAL_TYPE);
      // Deposits and other balance changes aren't trades.
      if(type != DEAL_TYPE_BUY && type != DEAL_TYPE_SELL)
         continue;
      batch += (inBatch > 0 ? "," : "") + DealJson(ticket);
      inBatch++;
      datetime when = (datetime)HistoryDealGetInteger(ticket, DEAL_TIME);
      if(when > newest)
         newest = when;
      if(inBatch == BATCH_SIZE)
        {
         if(!Send(batch))
            return;
         batch = "";
         inBatch = 0;
        }
     }
   // An empty send still tells your journal the connector is running.
   if(!Send(batch))
      return;
   if(newest > cursor)
      GlobalVariableSet(g_key, (double)newest);
   Comment("TradeNest FX Sync: up to date at ", TimeToString(TimeLocal(), TIME_DATE | TIME_MINUTES));
  }

int OnInit()
  {
   if(JournalAddress == "" || AccessToken == "")
     {
      Alert("TradeNest FX Sync: enter your journal address and access token.");
      return INIT_PARAMETERS_INCORRECT;
     }
   EventSetTimer(TICK_SECONDS);
   return INIT_SUCCEEDED;
  }

void OnDeinit(const int reason)
  {
   EventKillTimer();
   Comment("");
  }

void OnTimer()
  {
   if(!g_newDeal && TimeLocal() - g_lastSync < MathMax(SyncSeconds, 10))
      return;
   g_newDeal = false;
   g_lastSync = TimeLocal();
   Sync();
  }

void OnTradeTransaction(const MqlTradeTransaction &trans, const MqlTradeRequest &request, const MqlTradeResult &result)
  {
   // A deal may not be in the history yet, so it's picked up on the next short tick.
   if(trans.type == TRADE_TRANSACTION_DEAL_ADD)
      g_newDeal = true;
  }
//+------------------------------------------------------------------+
