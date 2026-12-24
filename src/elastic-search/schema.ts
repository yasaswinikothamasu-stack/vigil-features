export const typeDefs = `
  type Query {
    hello(name: String): String
    getGmailConsentUrl(input:token!):url
    getImportantNotifications(input:notificationInput):ImportantNotificationsResponse
    getUniquegmails(input:UniqueGmailInput!):[SenderStats]
    askAssistant(input:AssistantInput!):AssistantResponse
  }
    
  input SearchInput {
    query: String!, 
    limit: Int = 5
    }

 
  input AssistantInput{
   question:String!
  }

  type AssistantResponse {
  message: String!
  }

  input UniqueGmailInput{
  isEmail:Boolean!
  }
  type SenderStats{
    senderEmail:String
    senderName:String
    emailCount:Int
  }
  type Mutation {
  signUp(input: SignUpInput!): SignUpResponse!
  resendOtp(input: ResendOtpInput!): VerifyOtpResponse!
  verifyPhoneOtp(input: VerifyPhoneOtpInput!): VerifyOtpResponse!
  verifyEmailOtp(input: VerifyEmailOtpInput!): VerifyOtpResponse!
  signIn(input: SignInInput!): SignInResponse!
  signInWithGoogle(input: GoogleSignInInput!): SignInResponse!
  # Removes access at Google and hides the stored mail data. Connecting again brings it back.
  disconnectGmail: GmailMessageResponse!
  # Second step after disconnectGmail: deletes the hidden mail data for good.
  deleteGmailData(input: DeleteGmailDataInput!): GmailMessageResponse!
  creatingEmailContact(input:ContactInput!):ContactInResponse!
  updatingEmailContact(input:UpdateContact!):String!
  creatingContact(input: CreateContactInput!): CreateContactResponse!
  updateMsgConsent(input: UpdateMsgConsentInput!): UpdateMsgConsentResponse!
  sendMessage(input: SendMessageInput!): SendMessageResponse!
  topPriorityNotifications(limit: Int = 3): [PriorityNotification!]!
  }
  type PriorityNotification {
  messageId: ID!
  senderName: String
  content: String!
  basePriorityScore: Int!
  finalScore: Int!
  sentAt: String!
  channel:String!
  }
  input SignUpInput {
  email: String!
  phone: String!
  name: String!
  password: String!
  }
  input UpdateContact{
  senderEmail:String!
  relationship:Relation!
  }
  enum Relation{
    FAMILY
    CO_WORKER
    FRIEND
    BOSS
    BUSINESS
    BANK
    ECOMMERCE
    OTHER
  }
  type UpdateContactResponse{
  message:Boolean
  }
  input ContactInput{
  senderEmail:String!
  }
  type ContactInResponse{
    message:Boolean!
  }
  input token{
    token:String!
  }
  type url{
    url:String!
  }
  type SignUpResponse {
    message: String!
  }

type ImportantNotificationsResponse {
  count: Int!
  notifications: [Notification!]
}

type Notification{
  senderEmail:String
  senderName:String
  subject:String
  priorityScore:Int
}

input notificationInput{
 limit: Int
  minPriority: Int
}

type VerifyOtpResponse {
  message: String!
}
input SignInInput {
  identifier: String!  # email OR phone
  password: String!
}

# Google ID token (JWT) from a Google sign-in, e.g. the vigil-mcp connect flow
input GoogleSignInInput {
  idToken: String!
  # Set when the user also granted Gmail access: stored so Vigil can sync their mail
  gmailRefreshToken: String
}

input DeleteGmailDataInput {
  # Must be true: send it only after the user confirms, because this cannot be undone.
  confirm: Boolean!
}

type GmailMessageResponse {
  message: String!
}

type SignInResponse {
  message: String!
  userId: ID!
  token: String!
}

input ResendOtpInput {
  email: String
  phone: String
}

input VerifyPhoneOtpInput {
  phone: String!
  otp: String!
}

input VerifyEmailOtpInput {
  email: String!
  otp: String!
}
  input CreateContactInput {
  contactUserId: ID!
  relationship: String
}

type CreateContactResponse {
  id: ID!
  email: String
  phone: String
  relationship: String
}
  input UpdateMsgConsentInput {
  consent: Boolean!
}

type UpdateMsgConsentResponse {
  message: String!
  isMsgConsent: Boolean!
}
  input SendMessageInput {
  contactId: ID!
  channel: String!
  subject: String
  messageType: String
  content: String!
}

type SendMessageResponse {
  id: ID!
  priorityScore: Int!
}
`;
